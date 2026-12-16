import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { DOMAIN_NAME, SCHEMA_VERSION, TABLES } from '../../src/domain/records.js'
import { MIGRATIONS, runMigrations, verifyIntegrity } from '../../src/storage/spec.js'
import { verifyReport } from '../../scripts/host-e2e/verify-report.mjs'
import { syncDirectoryBestEffort } from '../../scripts/backup-verify.mjs'
import { createHarness, SESSION_A, THREE_STEPS } from '../helpers/harness.js'

const time = (minutes: number) => new Date(Date.UTC(2026, 11, 7, 0, minutes)).toISOString()
let directory: string
let storage: string
let backup: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-task-evidence-'))
  storage = join(directory, 'storage.json')
  backup = join(directory, 'backup.json')
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

function backupCli(action: string, ...args: string[]) {
  const result = spawnSync(process.execPath, ['scripts/backup-verify.mjs', action, '--backup', backup, ...args], { encoding: 'utf8' })
  if (result.error) throw result.error
  return result
}

function readResult(result: ReturnType<typeof backupCli>) {
  if (result.status !== 0) throw new Error(result.stderr)
  return JSON.parse(result.stdout)
}

function createBackup(source = storage) {
  return backupCli('backup', '--storage', source, '--offline', '--dsh-version', '0.2.2-rc.5')
}

async function hostFile(version: number, active: boolean) {
  const harness = createHarness({ schedule: false })
  try {
    const { taskId } = await harness.call('task_create', SESSION_A, { title: '离线备份测试', steps: THREE_STEPS })
    const { runId, executionToken } = await harness.call('task_run', SESSION_A, { taskId, manualRunId: 'backup-test-run' })
    expect(runId).toEqual(expect.any(String))
    if (!active) {
      expect(await harness.call('task_run_finish', SESSION_A, { runId, executionToken, status: 'failed', error: { message: 'Test ended' } }))
        .toMatchObject({ status: 'failed' })
    }
    const tables = Object.fromEntries(Object.values(TABLES).map(name => [name, Object.fromEntries(harness.facility!.domain!.table(name).entries())]))
    if (version === 1) {
      for (const name of [TABLES.meta, TABLES.activeRuns, TABLES.runIndex, TABLES.scheduleOps, TABLES.scheduleTests]) delete tables[name]
      for (const task of Object.values(tables[TABLES.tasks])) (task as { schemaVersion: number }).schemaVersion = 1
      for (const run of Object.values(tables[TABLES.runs])) {
        const row = run as Record<string, unknown>
        row.schemaVersion = 1
        for (const field of ['lastHeartbeatAt', 'leaseExpiresAt', 'executionToken', 'requiresExecutionToken', 'executionGeneration']) delete row[field]
      }
    }
    return { unit: { name: DOMAIN_NAME, version }, global: null, tables }
  } finally {
    await harness.dispose()
  }
}

describe('offline backup and restore', () => {
  it('round-trips the host snapshot and preserves the previous target without changing it during preview', async () => {
    const original = await hostFile(SCHEMA_VERSION, false)
    const target = join(directory, 'restored.json')
    const previous = { ...original, tables: { ...original.tables, [TABLES.idempotency]: {} } }
    await writeFile(storage, JSON.stringify(original))
    await writeFile(target, JSON.stringify(previous, null, 2))
    const created = readResult(createBackup())
    expect(created).toMatchObject({ schemaVersion: SCHEMA_VERSION, counts: { tasks: 1, runs: 1, steps: 3, activeRuns: 0 }, issues: [] })
    expect(readResult(backupCli('verify'))).toEqual(created)
    const backupBytes = await readFile(backup)
    expect(createBackup().status).toBe(1)
    expect(await readFile(backup)).toEqual(backupBytes)

    const preview = readResult(backupCli('restore', '--storage', target))
    expect(preview).toMatchObject({ dryRun: true, blockedByActiveRuns: false, sha256: created.sha256 })
    expect(await readFile(target, 'utf8')).toBe(JSON.stringify(previous, null, 2))
    expect(backupCli('restore', '--storage', target, '--apply', '--offline', '--confirm', preview.sha256).status).toBe(1)
    expect(backupCli('restore', '--storage', target, '--apply', '--confirm', preview.sha256, '--confirm-target', preview.targetSha256).status).toBe(1)

    await writeFile(target, JSON.stringify(previous, null, 4))
    expect(backupCli('restore', '--storage', target, '--apply', '--offline', '--confirm', preview.sha256, '--confirm-target', preview.targetSha256).status).toBe(1)
    const refreshed = readResult(backupCli('restore', '--storage', target))
    const result = readResult(backupCli('restore', '--storage', target, '--apply', '--offline', '--confirm', refreshed.sha256, '--confirm-target', refreshed.targetSha256))
    expect(result.applied).toBe(true)
    expect(await readFile(target, 'utf8')).toBe(JSON.stringify(original))
    expect(await readFile(result.rollbackFile, 'utf8')).toBe(JSON.stringify(previous, null, 4))
  })

  it('leaves current data alone when the destination has an active run or the backup is damaged', async () => {
    await writeFile(storage, JSON.stringify(await hostFile(SCHEMA_VERSION, false)))
    readResult(createBackup())
    const current = JSON.stringify(await hostFile(SCHEMA_VERSION, true))
    await writeFile(storage, current)
    const preview = readResult(backupCli('restore', '--storage', storage))
    expect(preview.blockedByActiveRuns).toBe(true)
    const args = ['--storage', storage, '--apply', '--offline', '--confirm', preview.sha256, '--confirm-target', preview.targetSha256]
    expect(backupCli('restore', ...args).stderr).toContain('禁止覆盖')
    expect(await readFile(storage, 'utf8')).toBe(current)

    const envelope = JSON.parse(await readFile(backup, 'utf8'))
    await writeFile(backup, JSON.stringify({ ...envelope, snapshot: Buffer.from('{}').toString('base64') }))
    expect(backupCli('restore', ...args).stderr).toContain('SHA-256')
    expect(await readFile(storage, 'utf8')).toBe(current)
  })

  it('rejects duplicate keys or a missing run step before creating a backup', async () => {
    const source = await hostFile(SCHEMA_VERSION, false)
    await writeFile(storage, JSON.stringify(source).replace('"global":null', '"global":null,"global":null'))
    expect(createBackup().stderr).toContain('重复 JSON 键')
    delete source.tables[TABLES.steps]![Object.keys(source.tables[TABLES.steps]!)[0]!]
    await writeFile(storage, JSON.stringify(source))
    expect(createBackup().stderr).toContain('运行快照缺少步骤记录')
    await expect(readFile(backup)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('restores a v1 snapshot for upgrade or rollback and rejects v2 to v1', async () => {
    const legacy = await hostFile(1, false)
    await writeFile(storage, JSON.stringify(legacy))
    const saved = readResult(createBackup())
    const target = join(directory, 'legacy.json')
    const preview = readResult(backupCli('restore', '--storage', target, '--engine', '1'))
    expect(preview).toMatchObject({ schemaVersion: 1, targetSha256: 'missing', counts: saved.counts })
    const restored = readResult(backupCli('restore', '--storage', target, '--engine', '1', '--apply', '--offline',
      '--confirm', preview.sha256, '--confirm-target', preview.targetSha256))
    expect(restored.rollbackFile).toBeNull()
    const restoredLegacy = JSON.parse(await readFile(target, 'utf8'))
    expect(restoredLegacy).toEqual(legacy)

    const harness = createHarness({ schedule: false })
    try {
      await harness.call('task_list', SESSION_A, {})
      const domain = harness.facility!.domain!
      await domain.table(TABLES.meta).delete('global')
      for (const [table, rows] of Object.entries(restoredLegacy.tables)) {
        for (const [key, value] of Object.entries(rows as Record<string, unknown>)) await domain.table(table).put(key, value)
      }
      await runMigrations(domain, MIGRATIONS, () => new Date(time(0)))
      expect(verifyIntegrity(domain)).toMatchObject({ taskCount: 1, runCount: 1, stepCount: 3, issues: [] })
      const upgraded = Object.fromEntries(Object.values(TABLES).map(name => [name, Object.fromEntries(domain.table(name).entries())]))
      await writeFile(storage, JSON.stringify({ ...legacy, tables: upgraded }))
    } finally {
      await harness.dispose()
    }
    backup = join(directory, 'upgraded-backup.json')
    expect(readResult(createBackup())).toMatchObject({ schemaVersion: SCHEMA_VERSION, storageVersion: 1, counts: saved.counts })
    expect(backupCli('verify', '--engine', '1').stderr).toContain('schema 版本')
  })

  it('tolerates unsupported directory fsync errors after restore while surfacing real I/O errors', async () => {
    const warnings: string[] = []
    const makeError = (code: string) => Object.assign(new Error(code), { code })
    for (const code of ['EINVAL', 'ENOTSUP', 'EROFS']) {
      await expect(syncDirectoryBestEffort('/tmp/fake-dir', async () => ({
        sync: async () => { throw makeError(code) },
        close: async () => {},
      }) as never, (msg: string) => warnings.push(msg))).resolves.toBeUndefined()
    }
    expect(warnings).toHaveLength(3)
    await expect(syncDirectoryBestEffort('/tmp/fake-dir', async () => ({
      sync: async () => { throw makeError('EIO') },
      close: async () => {},
    }) as never, (msg: string) => warnings.push(msg))).rejects.toMatchObject({ code: 'EIO' })
  })
})

describe('release evidence gate', () => {
  it('requires the exact release reference and 20 distinct completed and deduplicated deliveries', () => {
    const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
    const commit = 'a'.repeat(40)
    const completed = (index: number) => ({
      runId: 'run_' + index, claimedAt: time(index + 1), finishedAt: time(index + 2), status: 'succeeded',
      steps: [{ stepId: 'step_1', startedAt: time(index + 1), finishedAt: time(index + 2), status: 'completed' }],
    })
    const occurrences = Array.from({ length: 20 }, (_, index) => ({
      ...completed(index + 1), scheduleId: 'schedule_1', occurrenceKey: time(index + 1),
      deliveredAt: time(index + 1), receivedAt: time(index + 1), replayRunId: 'run_' + (index + 1),
      deduplicated: true, extraExecutions: 0,
    }))
    const report = {
      version, commit, dshVersion: '0.2.2-rc.5', nodeVersion: '24.13.0', verifiedAt: time(25), profile: 'isolated',
      execution: 'model-agent', manual: completed(0), occurrences,
      paused: { scheduleId: 'schedule_2', expectedAt: time(21), checkedAt: time(22), deliveries: 0 },
      agentUnavailable: { scheduleId: 'schedule_3', checkedAt: time(23), stage: 'unclaimed', finishedAt: null },
      restart: { stoppedAt: time(0), restartedAt: time(1), runId: 'run_2' },
      timeZone: { name: 'Asia/Shanghai', expectedAt: time(1), runId: 'run_1' },
    }
    const expected = { expectedVersion: version, commit }
    expect(verifyReport(report, expected)).toMatchObject({ realOccurrences: 20 })
    expect(() => verifyReport(report, { ...expected, commit: 'b'.repeat(40) })).toThrow('不一致')
    expect(() => verifyReport({ ...report, execution: 'scripted' }, expected)).toThrow('无效')
    expect(() => verifyReport({ ...report, occurrences: occurrences.slice(1) }, expected)).toThrow('无效')
    const duplicate = { ...occurrences[0], occurrenceKey: occurrences[1]!.occurrenceKey }
    expect(() => verifyReport({ ...report, occurrences: [duplicate, ...occurrences.slice(1)] }, expected)).toThrow('证据不一致')
    expect(() => verifyReport({ ...report, manual: { ...report.manual, steps: [] } }, expected)).toThrow('无效')
  })
})

it('E01 archives conflicting legacy reservations as evidence but refuses restoration', async () => {
  const data = await hostFile(2, false)
  const task = Object.values(data.tables[TABLES.tasks])[0] as any
  const key = 'schedule:sha256:old'
  data.tables[TABLES.idempotency]['broken'] = {
    taskId: task.taskId,
    ownerSessionId: SESSION_A,
    idempotencyKey: key,
    createdAt: time(0),
    updatedAt: time(0),
    state: 'reserved',
  }
  await writeFile(storage, JSON.stringify(data))
  const result = readResult(createBackup())
  expect(result.blockedByConflict).toBe(true)
  const target = join(directory, 'target.json')
  expect(
    backupCli(
      'restore',
      '--storage',
      target,
      '--apply',
      '--offline',
      '--confirm',
      result.sha256,
      '--confirm-target',
      'missing',
    ).status,
  ).toBe(1)
  await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('previews a corrupt target but requires extra consent and preserves its original bytes', async () => {
  await writeFile(storage, JSON.stringify(await hostFile(2, false)))
  readResult(createBackup())
  const damaged = '{"unit":'
  await writeFile(storage, damaged)
  const info = readResult(backupCli('restore', '--storage', storage))
  expect(info.targetCorrupted).toBe(true)
  const args = ['--storage', storage, '--apply', '--offline', '--confirm', info.sha256, '--confirm-target', info.targetSha256]
  expect(backupCli('restore', ...args).status).toBe(1)
  expect(await readFile(storage, 'utf8')).toBe(damaged)
  const done = readResult(backupCli('restore', ...args, '--allow-corrupted-target'))
  expect(await readFile(done.rollbackFile, 'utf8')).toBe(damaged)
  expect(JSON.parse(await readFile(storage, 'utf8')).unit.name).toBe(DOMAIN_NAME)
})

it('accepts a pending cascade only with durable protection for the same rule', async () => {
  const data = await hostFile(2, false)
  const task = Object.values(data.tables[TABLES.tasks])[0] as any
  const run = Object.values(data.tables[TABLES.runs])[0] as any
  const scheduleId = 'sch_test_1'
  Object.assign(run, { triggerType: 'schedule', scheduleId, occurrenceKey: time(1), finishedAt: time(2), pruneCutoff: time(3) })
  task.scheduleRef = { scheduleId, state: 'active', title: '复核', timingKind: 'every',
    timing: { kind: 'every', every_seconds: 60 }, createdAt: time(0), updatedAt: time(0), replayFloorAt: time(2) }
  data.tables[TABLES.steps] = {}
  data.tables[TABLES.runIndex] = {}
  data.tables[TABLES.idempotency] = {}
  await writeFile(storage, JSON.stringify(data))
  expect(createBackup().status).toBe(1)
  task.scheduleRef.replayFloorAt = time(3)
  await writeFile(storage, JSON.stringify(data))
  expect(readResult(createBackup())).toMatchObject({ blockedByConflict: false, issues: [] })
  expect(readResult(backupCli('verify')).blockedByConflict).toBe(false)
})

it('recovers a malformed active index but still protects readable running records', async () => {
  const data = await hostFile(2, false)
  await writeFile(storage, JSON.stringify(data))
  readResult(createBackup())
  const damaged = async (source: typeof data, index: unknown) => {
    const bytes = JSON.stringify({ ...source, tables: { ...source.tables, [TABLES.activeRuns]: index } })
    await writeFile(storage, bytes)
    return readResult(backupCli('restore', '--storage', storage))
  }
  expect((await damaged(await hostFile(2, true), 'broken')).blockedByActiveRuns).toBe(true)
  const live = await hostFile(2, true)
  expect((await damaged(data, Object.values(live.tables[TABLES.activeRuns]))).blockedByActiveRuns).toBe(true)
  expect((await damaged(data, ['broken'])).blockedByActiveRuns).toBe(false)
  const info = await damaged(data, 'corrupted')
  expect(info).toMatchObject({ targetCorrupted: true, blockedByActiveRuns: false })
  const done = readResult(backupCli('restore', '--storage', storage, '--apply', '--offline',
    '--confirm', info.sha256, '--confirm-target', info.targetSha256, '--allow-corrupted-target'))
  expect(JSON.parse(await readFile(done.rollbackFile, 'utf8')).tables[TABLES.activeRuns]).toBe('corrupted')
})
