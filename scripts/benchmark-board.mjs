// Reproduces the board read path with an isolated in-memory StorageDomain.
import { performance } from 'node:perf_hooks'
import { strict as assert } from 'node:assert'
import { configRefs } from '../dist/config.js'
import { TaskEngine } from '../dist/services/engine.js'
import { registerUiRoutes, ROUTE_PREFIX } from '../dist/services/http-routes.js'
import { TABLES } from '../dist/domain/records.js'

const now = new Date()
const iso = now.toISOString()
const sessionId = 'benchmark-board'
const tables = new Map(Object.values(TABLES).map(name => {
  const rows = new Map()
  return [name, {
    get size() { return rows.size }, keys: () => rows.keys(),
    get: key => rows.get(key), put: async (key, value) => { rows.set(key, value) },
    update: async (key, fn) => { rows.set(key, fn(rows.get(key))) },
    delete: async key => rows.delete(key),
    deleteMany: async keys => keys.reduce((count, key) => count + Number(rows.delete(key)), 0),
    entries: () => rows.entries(),
  }]
}))
const routes = new Map()
const context = {
  storageDomain: { open: async () => ({ table: name => tables.get(name), close: async () => {} }) },
  webServer: { register: ({ path, handler }) => { routes.set(path, handler); return () => routes.delete(path) } },
  inject: (_deps, callback) => callback(context),
}
const engine = new TaskEngine(context, configRefs(), () => iso)
await engine.ready
const definition = { stepId: 'stp_bench', title: 'Check sample', instruction: 'Check sample', required: true, order: 1 }

try {
  for (let i = 0; i < 100; i += 1) {
    const taskId = 'tsk_bench_' + i
    const title = 'Benchmark task ' + i
    await engine.repository.insertTask({ taskId, ownerSessionId: sessionId, title, status: 'active', revision: 1,
      steps: [definition], createdAt: iso, updatedAt: iso, schemaVersion: 2 })
    for (let j = 0; j < 10; j += 1) {
      const runId = `run_bench_${i}_${j}`
      const startedAt = new Date(now.getTime() - j * 10_000).toISOString()
      const status = j % 3 === 1 ? 'failed' : 'succeeded'
      const complete = status === 'succeeded'
      const run = { runId, taskId, taskRevision: 1, sessionId, taskOwnerSessionId: sessionId, triggerType: 'manual',
        status, progress: complete ? 100 : 0, totalSteps: 1, requiredCompleted: complete ? 1 : 0, requiredTotal: 1,
        startedAt, claimedAt: startedAt, updatedAt: startedAt, finishedAt: startedAt, schemaVersion: 2,
        templateSnapshot: { revision: 1, title, steps: [definition] } }
      await engine.repository.putStep({ ...definition, runId, taskId, updatedAt: startedAt, startedAt, finishedAt: startedAt,
        attempt: 1, status: complete ? 'completed' : 'failed' })
      await engine.repository.insertRun(run)
      await engine.repository.putRunIndex(run)
    }
  }

  registerUiRoutes(context, () => engine)
  const endpoints = [
    ['overview', 'timeZone=Asia%2FShanghai'], ['tasks', ''], ['task', 'taskId=tsk_bench_0'],
    ['run', 'runId=run_bench_0_0'], ['runs', 'status=failed'], ['notifications', ''], ['attention', 'scope=all'],
  ]
  const samples = 100
  const warmups = 15
  const p95Ms = {}
  for (const [path, query] of endpoints) {
    const url = `${ROUTE_PREFIX}/${path}?session=${sessionId}&${query}`
    const handler = routes.get(ROUTE_PREFIX + '/' + path)
    const request = { method: 'GET', url, headers: { host: '127.0.0.1' } }
    const call = async () => {
      let payload
      const response = { end: value => { payload = JSON.parse(value) } }
      await handler(request, response)
      assert.equal(response.statusCode, 200)
      assert.equal(payload.success, true)
    }
    for (let i = 0; i < warmups; i += 1) await call()
    const times = []
    for (let i = 0; i < samples; i += 1) {
      const start = performance.now()
      await call()
      times.push(performance.now() - start)
    }
    p95Ms[path] = Number(times.sort((a, b) => a - b)[94].toFixed(3))
  }
  console.log(JSON.stringify({ runtime: process.version, tasks: 100, runs: 1000, samples, warmups,
    scope: 'In-memory board handler and JSON response, no socket or native host', p95Ms }, null, 2))
} finally {
  await engine.dispose()
}
