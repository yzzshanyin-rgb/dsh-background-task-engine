// Synthetic single-writer storage. Run one case per process to isolate peak RSS.
// node scripts/benchmark-occurrences.mjs 50000 expired
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, unlink, rmdir } from 'node:fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { configRefs } from '../dist/config.js'
import { Repository } from '../dist/storage/repository.js'
import { verifyIntegrity } from '../dist/storage/spec.js'
import { RunService } from '../dist/services/run-service.js'
import { TABLES, stepKey, idempotencyKeyOf } from '../dist/domain/records.js'
import { occurrenceIdentity } from '../dist/utils/occurrence.js'

const R = Number(process.argv[2]),
  mode = process.argv[3]
assert([10000, 25000, 50000].includes(R) && ['idle', 'expired', 'mixed'].includes(mode))
let scans = {}
const maps = new Map()
const tables = new Map()
for (const name of Object.values(TABLES)) {
  const m = new Map()
  maps.set(name, m)
  tables.set(name, {
    get size() {
      return m.size
    },
    get: (k) => m.get(k),
    keys: () => m.keys(),
    entries: () => {
      scans[name] = (scans[name] ?? 0) + 1
      return m.entries()
    },
    put: async (k, v) => {
      m.set(k, v)
    },
    update: async (k, f) => {
      const v = f(m.get(k))
      m.set(k, v)
      return v
    },
    delete: async (k) => m.delete(k),
    deleteMany: async (keys) => keys.reduce((n, k) => n + Number(m.delete(k)), 0),
  })
}
const domain = { table: (n) => tables.get(n) }
const clock = () => new Date('2026-12-14T00:00:00Z')
const repo = new Repository(domain, clock)
const service = new RunService(repo, configRefs(), { record() {} }, clock)
const owner = 'bench-owner',
  taskId = 'tsk_bench',
  scheduleId = 'rule-bench'
const iso = clock().toISOString()
const defs = Array.from({ length: 10 }, (_, i) => ({
  stepId: 'step_' + i,
  order: i + 1,
  title: 'Add',
  instruction: '6+7',
  required: true,
}))
await repo.insertTask({
  taskId,
  ownerSessionId: owner,
  title: 'Bench',
  status: 'active',
  revision: 1,
  steps: defs,
  createdAt: iso,
  updatedAt: iso,
  schemaVersion: 2,
  scheduleRef: {
    scheduleId,
    state: 'active',
    timingKind: 'every',
    timing: { kind: 'every', every_seconds: 60 },
    title: 'Bench',
    createdAt: iso,
    updatedAt: iso,
  },
})
const keep = new Set()
for (let i = 0; i < R; i++) {
  const expired = mode === 'expired' || (mode === 'mixed' && i % 2 === 0)
  const stamp = new Date(Date.UTC(2026, expired ? 0 : 11, 1) + i * 1000).toISOString()
  const runId = 'run_' + i
  const steps = defs.slice(0, 3 + (i % 8))
  const key = occurrenceIdentity(owner, taskId, scheduleId, stamp)
  // A deliberately inconsistent owner must survive cleanup.
  const conflict = mode === 'mixed' && i === 0
  if (!expired || conflict) keep.add(runId)
  const run = {
    runId,
    taskId,
    taskRevision: 1,
    sessionId: owner,
    taskOwnerSessionId: owner,
    triggerType: 'schedule',
    scheduleId,
    occurrenceKey: stamp,
    idempotencyKey: key,
    status: 'succeeded',
    startedAt: stamp,
    updatedAt: stamp,
    finishedAt: stamp,
    requiredTotal: steps.length,
    requiredCompleted: steps.length,
    totalSteps: steps.length,
    progress: 100,
    schemaVersion: 2,
    templateSnapshot: { revision: 1, title: 'Bench', steps },
  }
  if (mode === 'mixed' && i === 1) run.recoveryCheckpoint = { runId: 'run_already_claimed', claimed: true }
  maps.get(TABLES.runs).set(runId, run)
  maps
    .get(TABLES.idempotency)
    .set(idempotencyKeyOf(taskId, key), {
      taskId,
      idempotencyKey: key,
      ownerSessionId: conflict ? 'contradiction' : owner,
      runId,
      state: 'committed',
      createdAt: stamp,
      updatedAt: stamp,
    })
  for (const s of steps)
    maps
      .get(TABLES.steps)
      .set(stepKey(runId, s.stepId), { ...s, taskId, runId, attempt: 1, status: 'completed', updatedAt: stamp })
}
const info = { R, S: repo.steps.size, K: repo.idempotency.size, mode }
async function measure(fn) {
  scans = {}
  const start = performance.now()
  await fn()
  return { ms: Math.round(performance.now() - start), scans: { ...scans } }
}
// NDJSON physical file throughput is separate from in-memory plugin computation.
const dir = await mkdtemp(join(tmpdir(), 'occurrence-'))
const path = join(dir, 'rows.ndjson')
info.fileWrite = await measure(async () => {
  const stream = createWriteStream(path, { flags: 'wx' })
  for (const [name, m] of maps)
    for (const [k, v] of m) if (!stream.write(JSON.stringify([name, k, v]) + '\n')) await once(stream, 'drain')
  stream.end()
  await once(stream, 'finish')
})
info.fileRead = await measure(async () => {
  let bytes = 0
  for await (const chunk of createReadStream(path)) bytes += chunk.length
  info.bytes = bytes
})
await unlink(path)
await rmdir(dir)
info.recover = await measure(() => service.recoverCreations())
info.verify = await measure(() => {
  assert.equal(verifyIntegrity(domain).ok, mode !== 'mixed')
})
let total = 0,
  batches = 0
const start = performance.now()
async function batch() {
  const n = (await service.prune(200)).runsDeleted
  if (!n && repo.runs.size !== keep.size) throw Error('No progress with eligible rows')
  total += n
  if (n) batches++
}
info.batch = await measure(batch)
while (repo.runs.size > keep.size) await batch()
info.fullMs = Math.round(performance.now() - start)
assert.equal(total, R - keep.size)
assert.deepEqual(new Set(repo.runs.keys()), keep)
assert.equal(repo.activeRuns.size, 0)
assert.equal(repo.idempotency.size, keep.size)
assert.equal(repo.runIndex.size, keep.size - (mode === 'mixed' ? 1 : 0))
assert.equal(service.occurrences.byKey.size, keep.size)
assert.equal(service.occurrences.conflicts.size, mode === 'mixed' ? 1 : 0)
for (const [, s] of repo.steps.entries()) assert(keep.has(s.runId))
assert.equal(
  repo.requireTask(taskId).scheduleRef.replayFloorAt,
  mode === 'idle' ? undefined : '2026-09-15T00:00:00.000Z',
)
for (const id of keep) {
  const row = repo.requireRun(id)
  assert.equal(service.occurrences.byKey.get(row.idempotencyKey), id)
  assert.equal(repo.getIdempotency(taskId, row.idempotencyKey).runId, id)
  for (const step of row.templateSnapshot.steps) assert(repo.steps.get(stepKey(id, step.stepId)))
}
if (mode === 'mixed') {
  assert.deepEqual(repo.requireRun('run_1').recoveryCheckpoint, { runId: 'run_already_claimed', claimed: true })
  assert(service.occurrences.unsafe.has('run_0'))
}
if (mode === 'expired') {
  assert.equal(
    service.occurrences.unsafe.size + service.occurrences.frozen.size + service.occurrences.frozenRules.size,
    0,
  )
}
console.log(
  JSON.stringify({
    ...info,
    batches,
    total,
    remaining: keep.size,
    peakMiB: Math.round(process.resourceUsage().maxRSS / 1024),
  }),
)
