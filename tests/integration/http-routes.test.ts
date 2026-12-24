/**
 * The task board's data channel (PRD §6): the routes must answer only for the
 * session the page names, and every write goes through the same services (and
 * therefore the same permissions) as the tools.
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

import { ROUTE_PREFIX, registerUiRoutes } from '../../src/services/http-routes.js'
import type { ExecutionDispatchAdapter } from '../../src/services/execution-dispatch.js'
import { boardOverview } from '../../src/services/board-center.js'
import { TaskEngine } from '../../src/services/engine.js'
import { createRunTools } from '../../src/tools/run-tools.js'
import { FakeDomainFacility, FakeSchedule } from '../helpers/fakes.js'
import { configRefs } from '../../src/config.js'
import { SESSION_A, SESSION_B, THREE_STEPS } from '../helpers/harness.js'

interface Reply {
  status: number
  headers: Record<string, string>
  body: Record<string, unknown>
}

function createServer(): {
  ctx: { inject: (deps: string[], callback: (scoped: unknown) => void) => void }
  routes: Map<string, (req: unknown, res: unknown) => Promise<void>>
  dispose: () => void
} {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const dispose: Array<() => void> = []
  const ctx = {
    inject: (_deps: string[], callback: (scoped: unknown) => void) => {
      callback({
        webServer: {
          register: (route: { path: string; handler: (req: unknown, res: unknown) => Promise<void> }) => {
            routes.set(route.path, route.handler)
            return () => routes.delete(route.path)
          },
        },
        effect: (factory: () => () => void) => {
          dispose.push(factory())
        },
      })
    },
  }
  return { ctx, routes, dispose: () => dispose.forEach((fn) => fn()) }
}

async function call(
  routes: Map<string, (req: unknown, res: unknown) => Promise<void>>,
  path: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string>; remoteAddress?: string } = {},
): Promise<Reply> {
  const handler = routes.get(`${ROUTE_PREFIX}${path.split('?')[0]}`)
  if (handler === undefined) throw new Error(`未注册路由 ${path}`)
  const bodyText = options.body === undefined ? '' : JSON.stringify(options.body)
  const req = {
    method: options.method ?? 'GET',
    url: `${ROUTE_PREFIX}${path}`,
    headers: { host: '127.0.0.1:62070', ...(options.headers ?? {}) },
    socket: options.remoteAddress ? { remoteAddress: options.remoteAddress } : undefined,
    async *[Symbol.asyncIterator]() {
      if (bodyText !== '') yield Buffer.from(bodyText)
    },
  }
  let status = 0
  let payload = ''
  const headers: Record<string, string> = {}
  const res = {
    setHeader: (name: string, value: string) => {
      headers[name.toLowerCase()] = String(value)
    },
    end: (text: string) => {
      payload = text
    },
    get statusCode() {
      return status
    },
    set statusCode(value: number) {
      status = value
    },
  }
  await handler(req, res)
  return { status, headers, body: JSON.parse(payload) as Record<string, unknown> }
}

async function build(schedule = new FakeSchedule(), dispatch?: ExecutionDispatchAdapter): Promise<{
  routes: Map<string, (req: unknown, res: unknown) => Promise<void>>
  engine: TaskEngine
  taskId: string
  runId: string
}> {
  const facility = new FakeDomainFacility()
  const engine = new TaskEngine(
    {
      storageDomain: facility,
      schedule,
      emit: () => undefined,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      inject: () => undefined,
      effect: () => undefined,
    },
    configRefs({ autoDispatchEnabled: dispatch !== undefined }),
    () => new Date().toISOString(),
    dispatch,
  )
  const server = createServer()
  registerUiRoutes(server.ctx as never, () => engine)
  await engine.ready
  const task = await engine.taskService.create({ sessionId: SESSION_A, title: '看板任务', steps: THREE_STEPS.map((s) => ({ ...s })) })
  const started = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId })
  return { routes: server.routes, engine, taskId: task.taskId, runId: started.run.runId }
}

describe('TOP1 board execution', () => {
  it('FR-101 creates one queued snapshot for ten duplicate requests and rejects a different intent', async () => {
    const { routes, engine } = await build()
    try {
      const task = await engine.taskService.create({ sessionId: SESSION_A, title: '看板执行测试', steps: THREE_STEPS })
      const other = await engine.taskService.create({ sessionId: SESSION_A, title: '其他看板任务', steps: THREE_STEPS })
      const body = { action: 'start-run', session: SESSION_A, taskId: task.taskId, expectedRevision: 1, requestId: 'request_top101' }
      const post = (patch = {}) => call(routes, '/action', { method: 'POST', body: { ...body, ...patch } })
      const results = await Promise.all(Array.from({ length: 10 }, () => post()))
      expect(results.every(r => r.status === 200)).toBe(true)
      const runId = results[0]!.body.runId
      expect(new Set(results.map(r => r.body.runId))).toEqual(new Set([runId]))
      expect(results[0]!.body).toMatchObject({ status: 'queued', dispatch: { status: 'unavailable' } })
      expect((await post({ taskId: other.taskId })).body).toMatchObject({ error: { code: 'TASK_REQUEST_CONFLICT' } })
      expect((await post({ expectedRevision: 3 })).body).toMatchObject({ error: { code: 'TASK_REQUEST_CONFLICT' } })
      expect((await post({ requestId: 'request_top102' })).body).toMatchObject({ error: { code: 'TASK_ALREADY_RUNNING' } })
      await engine.taskService.update({ sessionId: SESSION_A, taskId: task.taskId, expectedRevision: 1, title: '更改标题' })
      const detail = await call(routes, `/run?session=${SESSION_A}&runId=${runId}`)
      expect(detail.body.run).toMatchObject({ title: task.title, status: 'queued', claimedAt: null, executionMs: null,
        dispatch: { status: 'unavailable', manualPrompt: expect.stringContaining(String(runId)) } })
      expect(JSON.stringify(detail.body)).not.toContain('executionToken')
      expect((await call(routes, `/run?session=${SESSION_B}&runId=${runId}`)).status).toBe(404)
      await expect(engine.runService.begin({ sessionId: SESSION_B, runId: String(runId) })).rejects
        .toMatchObject({ code: 'TASK_RUN_NOT_FOUND' })
      await expect(engine.runService.begin({ sessionId: SESSION_A, taskId: other.taskId, runId: String(runId) })).rejects
        .toMatchObject({ code: 'TASK_RUN_NOT_FOUND' })
      const [first, ...others] = await Promise.allSettled(Array.from({ length: 20 },
        () => engine.runService.begin({ sessionId: SESSION_A, runId: String(runId) })))
      expect(first).toMatchObject({ status: 'fulfilled', value: { run: { executionToken: expect.any(String) } } })
      expect(others.every(result => result.status === 'rejected')).toBe(true)
    } finally { await engine.dispose() }
  })

  it('FR-102 persists before delivery, preserves uncertainty after receipt-write failure and never repeats it', async () => {
    const dispatch = vi.fn(async () => ({ status: 'accepted' as const, hostMessageId: 'host-receipt' }))
    const { routes, engine } = await build(undefined, { available: true, dispatch })
    try {
      const task = await engine.taskService.create({ sessionId: SESSION_A, title: '投递验证', steps: THREE_STEPS })
      const body = { action: 'start-run', session: SESSION_A, taskId: task.taskId, expectedRevision: 1, requestId: 'request_top103' }
      const post = (patch = {}) => call(routes, '/action', { method: 'POST', body: { ...body, ...patch } })
      const write = vi.spyOn(engine.repository, 'insertRun').mockRejectedValueOnce(new Error('test write failure'))
      expect((await post()).status).toBeGreaterThanOrEqual(400)
      expect(dispatch).not.toHaveBeenCalled()
      write.mockRestore()
      const save = engine.repository.saveBoardRunRequest.bind(engine.repository)
      vi.spyOn(engine.repository, 'saveBoardRunRequest').mockImplementation(row => row.dispatchStatus === 'accepted'
        ? Promise.reject(new Error('test receipt-write failure')) : save(row))
      const created = await post()
      expect(created.body).toMatchObject({ status: 'queued', dispatch: { status: 'unknown' } })
      const runId = created.body.runId
      expect((await post()).body).toMatchObject({ runId, deduplicated: true, dispatch: { status: 'unknown' } })
      const retry = await post({ action: 'dispatch-run', runId, requestId: 'request_retry01', confirmed: true })
      expect(retry.body).toMatchObject({ runId, status: 'queued', dispatch: { status: 'unknown' } })
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ ownerSessionId: SESSION_A, runId,
        message: expect.stringContaining(String(runId)) }))
      expect(JSON.stringify(dispatch.mock.calls)).not.toContain('executionToken')
    } finally { await engine.dispose() }
  })

  it('FR-105 retries a rejected delivery using the original run and checks exact ownership', async () => {
    const dispatch = vi.fn().mockResolvedValueOnce({ status: 'rejected' }).mockResolvedValue({ status: 'accepted' })
    const { routes, engine } = await build(undefined, { available: true, dispatch })
    try {
      const task = await engine.taskService.create({ sessionId: SESSION_A, title: '继续投递', steps: THREE_STEPS })
      const start = await call(routes, '/action', { method: 'POST', body: {
        action: 'start-run', session: SESSION_A, taskId: task.taskId, expectedRevision: 1, requestId: 'request_top105',
      } })
      expect(start.body).toMatchObject({ status: 'queued', dispatch: { status: 'rejected' } })
      const retry = { action: 'dispatch-run', session: SESSION_A, taskId: task.taskId,
        runId: start.body.runId, requestId: 'request_retry2', confirmed: true }
      expect((await call(routes, '/action', { method: 'POST', body: { ...retry, session: SESSION_B } })).status).toBe(404)
      const retried = await call(routes, '/action', { method: 'POST', body: retry })
      expect(retried.body).toMatchObject({ runId: start.body.runId, status: 'queued', dispatch: { status: 'accepted' } })
      expect((await call(routes, '/action', { method: 'POST', body: retry })).body).toMatchObject({ runId: start.body.runId })
      expect(dispatch).toHaveBeenCalledTimes(2)
    } finally { await engine.dispose() }
  })
  it('FR-105 serializes cancel against claim and rejects later claims of a cancelled run', async () => {
    const { engine } = await build()
    try {
      for (const cancelFirst of [true, false]) {
        const task = await engine.taskService.create({ sessionId: SESSION_A, title: '排队竞争', steps: THREE_STEPS })
        const { run } = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId, defer: true })
        const claim = () => engine.runService.begin({ sessionId: SESSION_A, runId: run.runId })
        const cancel = () => engine.runService.cancelQueued(SESSION_A, task.taskId, run.runId)
        const results = await Promise.allSettled(cancelFirst ? [cancel(), claim()] : [claim(), cancel()])
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
        const cancelWon = results[cancelFirst ? 0 : 1]?.status === 'fulfilled'
        expect(engine.repository.getRun(run.runId)?.status).toBe(cancelWon ? 'skipped' : 'running')
        if (cancelWon) await expect(claim()).rejects.toMatchObject({ code: 'TASK_RUN_ALREADY_FINISHED' })
      }
      const task = await engine.taskService.create({ sessionId: SESSION_B, title: '取消认领', steps: THREE_STEPS })
      const { run } = await engine.runService.start({ sessionId: SESSION_B, taskId: task.taskId, defer: true })
      await engine.runService.cancelQueued(SESSION_B, task.taskId, run.runId)
      await expect(engine.runService.begin({ sessionId: SESSION_B, runId: run.runId })).rejects
        .toMatchObject({ code: 'TASK_RUN_ALREADY_FINISHED' })
    } finally { await engine.dispose() }
  })

  it('FR-103 returns the unique claim after a derived metadata write fails', async () => {
    const { engine } = await build()
    try {
      const task = await engine.taskService.create({ sessionId: SESSION_A, title: '认领持久化', steps: THREE_STEPS })
      const { run } = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId, defer: true })
      vi.spyOn(engine.repository, 'refreshActiveRunLease').mockRejectedValueOnce(new Error('test lease index write'))
      const start = () => engine.runService.begin({ sessionId: SESSION_A, runId: run.runId })
      const first = await start()
      expect(first.deduplicated).toBe(false)
      expect(first.run).toMatchObject({ status: 'running', executionToken: expect.any(String) })
      await expect(start()).rejects.toMatchObject({ code: 'TASK_PERMISSION_DENIED' })
      const repeated = await engine.runService.begin({ sessionId: SESSION_A, runId: run.runId, executionToken: first.run.executionToken })
      expect(repeated).toMatchObject({ deduplicated: true, run: { executionToken: first.run.executionToken } })
    } finally { await engine.dispose() }
  })

  it('FR-107 returns stable notification IDs and keeps results scoped to the owning session', async () => {
    const { routes, engine, runId } = await build()
    try {
      await engine.runService.finish({ sessionId: SESSION_A, runId,
        executionToken: engine.repository.getRun(runId)?.executionToken, status: 'failed',
        error: { code: 'TEST', message: 'failed test run' } })
      const list = () => call(routes, '/notifications?session=' + SESSION_A)
      const first = await list()
      expect(first.body.items).toEqual([expect.objectContaining({ id: expect.any(String), kind: 'failed', runId })])
      expect((await list()).body.items).toEqual(first.body.items)
      expect((await call(routes, '/notifications?session=' + SESSION_B)).body.items).toEqual([])
      expect(JSON.stringify(first.body)).not.toContain('executionToken')
    } finally { await engine.dispose() }
  })

})

describe('TOP2 board liveness', () => {
  it('requires current confirmation, ignores foreign runs, audits the manual decision and scopes the bounded scan', async () => {
    const { routes, engine, taskId, runId } = await build()
    try {
      await engine.repository.mutateRun(runId, run => ({ ...run,
        lastHeartbeatAt: '2000-01-01T00:00:00.000Z', leaseExpiresAt: '2000-01-01T00:00:00.000Z' }))
      const check = await call(routes, '/health-check', { method: 'POST', body: { session: SESSION_B } })
      expect(check.body).toMatchObject({ scanned: 0, interrupted: 0 })
      const detail = await call(routes, `/run?session=${SESSION_A}&runId=${runId}`)
      const preview = detail.body.livenessPreview as Record<string, unknown>
      const request = { action: 'verify-run-liveness', session: SESSION_A, taskId, runId, ...preview,
        decision: 'executor_stopped', requestId: 'confirm_liveness', confirmed: true }
      const post = (body = {}) => call(routes, '/action', { method: 'POST', body: { ...request, ...body } })
      expect((await post({ session: SESSION_B })).status).toBe(404)
      expect((await post({ confirmed: false })).body).toMatchObject({ error: { code: 'TASK_LIVENESS_UNVERIFIED' } })
      expect((await post({ requestId: 'manual_unknown', decision: 'unconfirmed' })).body).toMatchObject({ status: 'running' })
      expect((await post()).body).toMatchObject({ error: { code: 'TASK_LIVENESS_CHANGED' } })
      const updated = await call(routes, `/run?session=${SESSION_A}&runId=${runId}`)
      expect((await post({ ...updated.body.livenessPreview as Record<string, unknown> })).body)
        .toMatchObject({ status: 'interrupted', requiresRecoveryReview: true })
      expect(JSON.stringify(updated.body)).not.toContain('executionToken')
      expect(engine.repository.getRun(runId)?.livenessReview?.decision).toBe('executor_stopped')
    } finally { await engine.dispose() }
  })
})

describe('TOP3 task center', () => {
  it('FR-303/304/305 creates idempotently, preserves steps and snapshots, and reports partial batch results', async () => {
    const { routes, engine, taskId: runningTask } = await build()
    try {
      const post = (path: string, body: Record<string, unknown>) => call(routes, path, {
        method: 'POST', body: { session: SESSION_A, ...body },
      })
      const draft = { requestId: 'board_create_01', title: '示例任务中心', description: '目标任务', tags: [' 工作 ', '工作', '外部'],
        steps: [{ title: '外部核验', instruction: '执行一次', retryPolicy: 'manual_only' }] }
      const created = await Promise.all(Array.from({ length: 10 }, () => post('/task-create', draft)))
      expect(created.every(response => response.status === 200)).toBe(true)
      const taskId = String(created[0]!.body.taskId)
      expect(new Set(created.map(response => response.body.taskId))).toEqual(new Set([taskId]))
      expect((await post('/task-create', { ...draft, title: '另一任务' })).body)
        .toMatchObject({ error: { code: 'TASK_REQUEST_CONFLICT' } })
      expect((await post('/task-create', { ...draft, requestId: 'board_invalid_1', steps: [] })).status).toBe(400)
      const edit = (session: string) => call(routes, `/task-edit?session=${session}&taskId=${taskId}`)
      expect((await edit(SESSION_B)).status).toBe(404)
      const current = (await edit(SESSION_A)).body.task as Record<string, any>
      expect(current.tags).toEqual(['工作','外部'])
      expect(current.steps[0]).toMatchObject({ instruction: '执行一次', retryPolicy: 'manual_only' })
      const run = await engine.runService.start({ sessionId: SESSION_A, taskId })
      const update = { action: 'update-task', taskId, expectedRevision: 1,
        steps: [{ stepId: current.steps[0].stepId, title: '换标题', instruction: '执行一次' }] }
      expect((await post('/action', update)).body).toMatchObject({ revision: 2 })
      expect((await post('/action', update)).body).toMatchObject({ error: { code: 'TASK_REVISION_CONFLICT' } })
      expect((await edit(SESSION_A)).body.task).toMatchObject({ steps: [
        { stepId: current.steps[0].stepId, retryPolicy: 'manual_only', title: '换标题' },
      ] })
      expect(engine.repository.getRun(run.run.runId)?.templateSnapshot.steps[0]?.title).toBe('外部核验')
      const copied = await post('/action', { action: 'copy-task', taskId, requestId: 'board_copy_01' })
      const copyId = String(copied.body.taskId)
      expect(engine.repository.getTask(copyId)).toMatchObject({ tags: ['工作','外部'], steps: [{ retryPolicy: 'manual_only' }] })
      expect(engine.repository.getTask(copyId)?.scheduleRef).toBeUndefined()
      expect(engine.repository.listRunsByTask(copyId)).toEqual([])
      const batch = await post('/batch-action', { action: 'archive', confirmed: true,
        items: [{ taskId: copyId, expectedRevision: 1 }, { taskId: runningTask, expectedRevision: 1 }] })
      expect(batch.body).toMatchObject({ items: [{ taskId: copyId, success: true },
        { taskId: runningTask, success: false, error: { code: 'TASK_ALREADY_RUNNING' } }] })
    } finally { await engine.dispose() }
  })

  it('FR-301/302/307 combines filters, sorts favorites first, pages history, and computes the day in the requested zone', async () => {
    const { routes, engine, runId, taskId } = await build()
    try {
      const one = await engine.taskService.create({ sessionId: SESSION_A, title: 'Alpha example', tags: ['工作'], steps: THREE_STEPS })
      const two = await engine.taskService.create({ sessionId: SESSION_A, title: 'Beta example', tags: ['工作'], steps: THREE_STEPS })
      await engine.taskService.update({ sessionId: SESSION_A, taskId: two.taskId, expectedRevision: 1, favorite: true })
      const base = `/tasks?session=${SESSION_A}&query=example&tag=${encodeURIComponent('工作')}&limit=1`
      const page1 = (await call(routes, base)).body
      expect(page1.items).toMatchObject([{ taskId: two.taskId, favorite: true }])
      expect((await call(routes, base + '&cursor=' + page1.nextCursor)).body.items).toMatchObject([{ taskId: one.taskId }])
      expect((await call(routes, base + '&sort=name')).body.items).toMatchObject([{ taskId: one.taskId }])
      const history = await call(routes, `/runs?session=${SESSION_A}&taskId=${taskId}&status=running&trigger=manual`)
      expect(history.body).toMatchObject({ total: 1, items: [{ runId }] })
      const overview = await call(routes, `/overview?session=${SESSION_A}&timeZone=Pacific%2FKiritimati`)
      expect(overview.body).toMatchObject({ timeZone: 'Pacific/Kiritimati', counts: { running: 1, enabledTasks: 3 } })
      expect((await call(routes, `/overview?session=${SESSION_B}&timeZone=Pacific%2FKiritimati`)).body)
        .toMatchObject({ counts: { running: 0, enabledTasks: 0 } })
      expect(JSON.stringify(history.body)).not.toContain('executionToken')
    } finally { await engine.dispose() }
  })

  it('FR-301 counts completion dates by the requested calendar day across a UTC boundary', async () => {
    const { engine, runId } = await build()
    try {
      await engine.repository.mutateRun(runId, row => ({ ...row, status: 'failed', finishedAt: '2026-12-10T00:30:00.000Z' }))
      const now = new Date('2026-12-10T08:30:00.000Z')
      expect(boardOverview(engine, SESSION_A, 'UTC', now).counts.failed).toBe(1)
      expect(boardOverview(engine, SESSION_A, 'America/Los_Angeles', now).counts.failed).toBe(0)
    } finally { await engine.dispose() }
  })

  it('FR-307 keeps saved history while redacting the raw execution credential from board results', async () => {
    const { routes, engine, taskId, runId } = await build()
    try {
      const token = engine.repository.getRun(runId)?.executionToken
      await engine.runService.finish({ sessionId: SESSION_A, runId, executionToken: token, status: 'failed',
        summary: inputSummary(token), error: { code: 'TEST', message: inputSummary(token) } })
      const result = await call(routes, `/run?session=${SESSION_A}&runId=${runId}`)
      const view = result.body.run as Record<string, unknown>
      expect(view.summary).toContain('[redacted]')
      expect(JSON.stringify(result.body)).not.toContain(token)
      expect(engine.repository.getRun(runId)?.summary).toContain(token)
      expect(view.taskId).toBe(taskId)
    } finally { await engine.dispose() }

    function inputSummary(value?: string) { return '用于验证脱敏 ' + value }
  })

  it('FR-306/308/309 validates native scheduling before any write and scopes pending items and diagnostics', async () => {
    const host = new FakeSchedule()
    const { routes, engine } = await build(host)
    try {
      const task = await engine.taskService.create({ sessionId: SESSION_A, title: '看板定时与诊断', steps: THREE_STEPS })
      const post = (body: Record<string, unknown>) => call(routes, '/action', { method: 'POST', body: {
        session: SESSION_A, action: 'configure-schedule', operation: 'create', taskId: task.taskId, expectedRevision: 1, ...body,
      } })
      expect((await post({ timing: { kind: 'cron', expression: '99 99 * * *', timeZone: 'Asia/Shanghai' } })).status).toBe(400)
      expect((await post({ timing: { kind: 'rrule', rrule: 'DTSTART:20261228T010000Z\nRRULE:FREQ=BOGUS' } })).status).toBe(400)
      expect(host.calls.filter(x => x.op === 'create')).toHaveLength(0)
      const timing = { kind: 'daily', hour: 9, minute: 30, timeZone: 'Asia/Shanghai' }
      expect((await post({ timing })).body).toMatchObject({ revision: 2, scheduleId: expect.any(String) })
      expect((await post({ timing })).body).toMatchObject({ error: { code: 'TASK_REVISION_CONFLICT' } })
      const detail = await call(routes, `/task?session=${SESSION_A}&taskId=${task.taskId}`)
      expect(detail.body.schedule).toMatchObject({ nextRunAt: expect.any(String), state: 'active' })
      await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId, defer: true })
      const pending = await call(routes, `/attention?session=${SESSION_A}&scope=all`)
      expect(pending.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ taskId: task.taskId, reason: 'queued' })]))
      const diagnostics = await call(routes, `/diagnostics?session=${SESSION_B}`)
      expect(diagnostics.body).toMatchObject({ pluginVersion: JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version, schemaVersion: 2, taskCount: 0, runCount: 0,
        capabilities: { scheduleAvailable: true, executorLivenessAvailable: false } })
      expect(JSON.stringify(diagnostics.body)).not.toContain(task.taskId)
    } finally { await engine.dispose() }
  })
})

describe('board routes', () => {
  it('shows an expired claim deadline on reads and settles the queue only when a write path runs', async () => {
    const { routes, engine } = await build()
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '等待认领', steps: THREE_STEPS })
    const { run } = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId, defer: true })
    await engine.repository.mutateRun(run.runId, row => ({ ...row, leaseExpiresAt: '2000-01-01T00:00:00.000Z' }))
    const result = await call(routes, `/run?session=${SESSION_A}&runId=${run.runId}`)
    expect(result.body.run).toMatchObject({ status: 'queued', queueExpired: true, awaitingAgent: false })
    const list = await call(routes, `/tasks?session=${SESSION_A}`)
    expect(list.body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: task.taskId, lastRun: expect.objectContaining({ queueExpired: true }) }),
    ]))
    await call(routes, `/attention?session=${SESSION_A}`)
    expect((await call(routes, `/status?session=${SESSION_A}`)).body.activeRunCount).toBe(1)
    expect(engine.repository.getRun(run.runId)?.status).toBe('queued')
    await expect(engine.runService.begin({ sessionId: SESSION_A, runId: run.runId })).rejects
      .toMatchObject({ code: 'TASK_RUN_ALREADY_FINISHED' })
    expect(engine.repository.getRun(run.runId)?.status).toBe('interrupted')
    const replacement = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId, defer: true })
    expect(replacement.run).toMatchObject({ status: 'queued' })
    expect(replacement.run.runId).not.toBe(run.runId)
    await engine.dispose()
  })

  it('reconciles from the board only when the owner confirms the current task version', async () => {
    const schedule = new FakeSchedule()
    const { routes, engine, taskId } = await build(schedule)
    try {
      const create = { sessionId: SESSION_A, taskId, timing: { kind: 'every' as const, everySeconds: 300 } }
      vi.spyOn(engine.repository, 'mutateTask').mockRejectedValueOnce(new Error('本地写入失败'))
      await expect(engine.taskService.scheduleCreate(create)).rejects.toThrow('本地写入失败')
      const [op] = engine.taskService.scheduleOperations(SESSION_A, taskId)
      await engine.taskService.update({ sessionId: SESSION_A, taskId, expectedRevision: 1, title: '编辑后的看板任务' })
      const request = { action: 'reconcile-schedule-op', session: SESSION_A, taskId, operationId: op!.operationId, expectedRevision: 2, confirmed: true }
      const post = (body: Record<string, unknown>) => call(routes, '/action', { method: 'POST', body: { ...request, ...body } })
      expect((await post({ confirmed: false })).status).toBe(400)
      expect((await post({ session: SESSION_B })).status).toBe(404)
      expect((await post({ expectedRevision: 1 })).body).toMatchObject({ error: { code: 'TASK_REVISION_CONFLICT' } })
      expect((await post({})).body).toMatchObject({ status: 'succeeded', revision: 3 })
      expect(schedule.calls.filter(x => x.op === 'create' || x.op === 'edit')).toHaveLength(1)
    } finally {
      await engine.dispose()
    }
  })


  it('limits board write bursts per session without limiting ordinary reads or other sessions', async () => {
    const { routes, engine, taskId } = await build()
    try {
      const action = { action: 'pause', taskId, expectedRevision: 1 }
      const request = (session: string) => call(routes, '/action', { method: 'POST',
        body: { ...action, session } })
      const results = await Promise.all(Array.from({ length: 35 }, () => request(SESSION_A)))
      expect(results.some(result => result.status === 429 && (result.body.error as any).code === 'TASK_RATE_LIMITED')).toBe(true)
      expect((await request(SESSION_B)).status).toBe(404)
      expect((await call(routes, '/tasks?session=' + SESSION_A)).status).toBe(200)
    } finally { await engine.dispose() }
  })

  it('registers the documented endpoints', async () => {
    const { routes, engine } = await build()
    expect([...routes.keys()].sort()).toEqual([
      `${ROUTE_PREFIX}/action`,
      `${ROUTE_PREFIX}/attention`,
      `${ROUTE_PREFIX}/batch-action`,
      `${ROUTE_PREFIX}/batch-status`,
      `${ROUTE_PREFIX}/diagnostics`,
      `${ROUTE_PREFIX}/health-check`,
      `${ROUTE_PREFIX}/notifications`,
      `${ROUTE_PREFIX}/overview`,
      `${ROUTE_PREFIX}/run`,
      `${ROUTE_PREFIX}/runs`,
      `${ROUTE_PREFIX}/status`,
      `${ROUTE_PREFIX}/task`,
      `${ROUTE_PREFIX}/task-create`,
      `${ROUTE_PREFIX}/task-edit`,
      `${ROUTE_PREFIX}/task-import`,
      `${ROUTE_PREFIX}/tasks`,
    ])
    await engine.dispose()
  })

  it('lists only the requesting session tasks, with health and trigger', async () => {
    const { routes, engine, taskId } = await build()
    const mine = await call(routes, `/tasks?session=${SESSION_A}`)
    expect(mine.status).toBe(200)
    const items = mine.body.items as Array<Record<string, unknown>>
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ taskId, status: 'active', trigger: 'manual' })
    expect((items[0]!.lastRun as Record<string, unknown>).health).toBe('normal')

    const other = await call(routes, `/tasks?session=${SESSION_B}`)
    expect((other.body.items as unknown[])).toHaveLength(0)
    await engine.dispose()
  })

  it('refuses to answer without a session', async () => {
    const { routes, engine } = await build()
    const reply = await call(routes, '/tasks')
    expect(reply.status).toBe(403)
    expect((reply.body.error as { code: string }).code).toBe('TASK_PERMISSION_DENIED')
    await engine.dispose()
  })

  it('rejects a malformed session selector instead of querying loosely', async () => {
    const { routes, engine } = await build()
    for (const bad of ['a', 'has space', 'sess/../etc', 'x'.repeat(200)]) {
      const reply = await call(routes, `/tasks?session=${encodeURIComponent(bad)}`)
      expect(reply.status).toBe(400)
      expect((reply.body.error as { code: string }).code).toBe('TASK_INVALID_ARGUMENTS')
    }
    await engine.dispose()
  })

  it('states the deployment model instead of implying authenticated sessions', async () => {
    const { routes, engine } = await build()
    const reply = await call(routes, `/status?session=${SESSION_A}`)
    expect(reply.body).toMatchObject({
      deploymentModel: 'local-single-user', sessionVerified: false, boardAuthenticated: false,
      boardBinding: 'unreported', boardDirectConnection: 'unreported',
    })
    await engine.dispose()
  })

  it('hides another session task behind the same not-found answer', async () => {
    const { routes, engine, taskId } = await build()
    const reply = await call(routes, `/task?session=${SESSION_B}&taskId=${taskId}`)
    expect(reply.status).toBe(404)
    expect((reply.body.error as { code: string }).code).toBe('TASK_NOT_FOUND')
    await engine.dispose()
  })

  it('returns the run timeline with per-step status and no internal token', async () => {
    const { routes, engine, runId } = await build()
    const reply = await call(routes, `/run?session=${SESSION_A}&runId=${runId}`)
    expect(reply.status).toBe(200)
    const steps = reply.body.steps as Array<Record<string, unknown>>
    expect(steps).toHaveLength(3)
    expect(steps[0]).toMatchObject({ order: 1, status: 'pending' })
    expect(JSON.stringify(reply.body)).not.toContain('exec_')
    await engine.dispose()
  })

  it('pauses and resumes a task through the same service the tools use', async () => {
    const { routes, engine, taskId } = await build()
    const paused = await call(routes, '/action', {
      method: 'POST',
      body: { session: SESSION_A, taskId, action: 'pause', expectedRevision: 1 },
    })
    expect((await call(routes, '/action', {
      method: 'POST', body: { session: SESSION_A, taskId, action: 'resume' },
    })).status).toBe(400)
    expect(paused.status).toBe(200)
    expect(paused.body).toMatchObject({ taskId, status: 'paused', revision: 2 })

    const resumed = await call(routes, '/action', {
      method: 'POST',
      body: { session: SESSION_A, taskId, action: 'resume', expectedRevision: 2 },
    })
    expect(resumed.body).toMatchObject({ status: 'active', revision: 3 })
    await engine.dispose()
  })

  it('rejects an unknown action and a non-POST write', async () => {
    const { routes, engine, taskId } = await build()
    const bad = await call(routes, '/action', { method: 'POST', body: { session: SESSION_A, taskId, action: 'explode' } })
    expect(bad.status).toBe(400)
    expect((bad.body.error as { code: string }).code).toBe('TASK_INVALID_ARGUMENTS')

    const wrongMethod = await call(routes, '/action', { body: { session: SESSION_A, taskId, action: 'pause' } })
    expect(wrongMethod.status).toBe(400)
    await engine.dispose()
  })

  it('reports engine status scoped to the caller', async () => {
    const { routes, engine } = await build()
    const reply = await call(routes, `/status?session=${SESSION_A}`)
    expect(reply.body).toMatchObject({ storageAvailable: true, activeRunCount: 1 })
    const other = await call(routes, `/status?session=${SESSION_B}`)
    expect(other.body).toMatchObject({ activeRunCount: 0 })
    await engine.dispose()
  })
})

describe('same-origin fence', () => {
  // The host does not gate plugin routes, so this fence is the only thing that
  // stops a page on another site from driving the board with the user's browser.
  it('refuses a cross-site fetch even when the Host looks local', async () => {
    const { routes, engine } = await build()
    const reply = await call(routes, `/tasks?session=${SESSION_A}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
    })
    expect(reply.status).toBe(403)
    expect((reply.body.error as { code: string }).code).toBe('TASK_PERMISSION_DENIED')
    await engine.dispose()
  })

  it('refuses an Origin that is not this listener', async () => {
    const { routes, engine } = await build()
    const reply = await call(routes, `/tasks?session=${SESSION_A}`, {
      headers: { origin: 'https://evil.example' },
    })
    expect(reply.status).toBe(403)
    await engine.dispose()
  })

  it('accepts the same-origin request the real page makes', async () => {
    const { routes, engine } = await build()
    const reply = await call(routes, `/tasks?session=${SESSION_A}`, {
      headers: { origin: 'http://127.0.0.1:62070', host: '127.0.0.1:62070' },
    })
    expect(reply.status).toBe(200)
    await engine.dispose()
  })

  it('refuses a Host that is not loopback, so DNS rebinding cannot reach it', async () => {
    const { routes, engine } = await build()
    const reply = await call(routes, `/tasks?session=${SESSION_A}`, {
      headers: { host: 'attacker.example:62070' },
    })
    expect(reply.status).toBe(403)
    await engine.dispose()
  })

  it('confirms a direct IPv6 same-origin request', async () => {
    const { routes, engine } = await build()
    const reply = await call(routes, `/status?session=${SESSION_A}`, {
      headers: { host: '[::1]:62070', origin: 'http://[::1]:62070', 'sec-fetch-site': 'same-origin' },
      remoteAddress: '::1',
    })
    expect(reply.status).toBe(200)
    expect(reply.body).toMatchObject({ boardAuthenticated: false, boardDirectConnection: 'verified' })
    await engine.dispose()
  })

  it('rejects opaque origins, scheme mismatches and forwarding on writes before mutation', async () => {
    const { routes, engine, taskId } = await build()
    for (const headers of [
      { origin: 'null' }, { origin: '' }, { origin: 'https://127.0.0.1:62070' },
      { forwarded: 'for=127.0.0.1' }, { 'x-forwarded-proto': 'http' }, { 'x-real-ip': '127.0.0.1' },
    ]) {
      const reply = await call(routes, '/action', {
        method: 'POST', headers: headers as Record<string, string>, remoteAddress: '127.0.0.1',
        body: { session: SESSION_A, taskId, action: 'pause', expectedRevision: 1 },
      })
      expect(reply.status).toBe(403)
      expect(reply.body).toMatchObject({ error: { code: 'TASK_PERMISSION_DENIED' } })
    }
    const detail = await call(routes, `/task?session=${SESSION_A}&taskId=${taskId}`)
    expect(detail.body.task).toMatchObject({ status: 'active', revision: 1 })
    await engine.dispose()
  })

  it('refuses a writable action from another origin', async () => {
    const { routes, engine, taskId } = await build()
    const reply = await call(routes, '/action', {
      method: 'POST',
      body: { session: SESSION_A, taskId, action: 'archive' },
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    })
    expect(reply.status).toBe(403)
    // The task is untouched.
    const detail = await call(routes, `/task?session=${SESSION_A}&taskId=${taskId}`)
    expect(detail.status).toBe(200)
    expect((detail.body.task as { status: string }).status).toBe('active')
    await engine.dispose()
  })
})

describe('admissionVerdict', () => {
  it('treats a bare request as same-origin but still requires a loopback Host', async () => {
    const { admissionVerdict } = await import('../../src/services/http-routes.js')
    expect(admissionVerdict({ headers: { host: '127.0.0.1:62070' } })).toEqual({ ok: true })
    expect(admissionVerdict({ headers: { host: 'localhost:62070' } })).toEqual({ ok: true })
    expect(admissionVerdict({ headers: { host: '[::1]:62070' } })).toEqual({ ok: true })
    expect(admissionVerdict({ headers: {} })).toMatchObject({ ok: false, status: 400 })
    expect(admissionVerdict({ headers: { host: 'example.com' } })).toMatchObject({ ok: false, status: 403 })
    expect(admissionVerdict({ headers: { host: '127.0.0.1:1', origin: 'https://evil.example' } }))
      .toMatchObject({ ok: false, status: 403 })
    expect(admissionVerdict({ headers: { host: '127.0.0.1:1', 'sec-fetch-site': 'cross-site' } }))
      .toMatchObject({ ok: false, status: 403 })
    expect(admissionVerdict({ headers: { host: '127.0.0.1:1', 'sec-fetch-site': 'same-site' } }))
      .toMatchObject({ ok: false, status: 403 })
    expect(admissionVerdict({ headers: { host: '127.0.0.1:1', 'sec-fetch-site': 'none' } })).toEqual({ ok: true })
    expect(admissionVerdict({ headers: { host: '127.0.0.1:62070' }, bindHost: '0.0.0.0' })).toMatchObject({ ok: false })
    expect(admissionVerdict({ headers: { host: '127.0.0.1:62070' }, remoteAddress: '10.0.0.7' })).toMatchObject({ ok: false })
    expect(admissionVerdict({ headers: { host: '127.0.0.1:62070' }, remoteAddress: '::ffff:127.0.0.1' })).toEqual({ ok: true })
    // An unauthenticated board is disabled on a non-loopback listener.
    expect(admissionVerdict({ headers: { host: '10.0.0.7:62070' }, bindHost: '10.0.0.7:62070' }))
      .toMatchObject({ ok: false, status: 403 })
  })
})

describe('board recovery and progress', () => {
  it('reads a recovery plan, checks it at submission, and gives the credential only to one claimant', async () => {
    const { routes, engine, taskId, runId } = await build()
    const [first, second, third] = await engine.runService.stepsOf(runId)
    for (const step of [first!, second!, third!]) {
      await engine.runService.reportStep({ sessionId: SESSION_A, runId, executionToken: engine.repository.getRun(runId)?.executionToken, stepId: step.stepId, action: 'started' })
      const action = step === first ? 'completed' : step === second ? 'skipped' : 'failed'
      if (action === 'skipped') {
        await expect(engine.runService.reportStep({ sessionId: SESSION_A, runId,
          executionToken: engine.repository.getRun(runId)?.executionToken, stepId: step.stepId, action }))
          .rejects.toMatchObject({ code: 'TASK_STEP_ORDER_INVALID', message: expect.stringContaining('必需步骤不能跳过') })
        // An older plugin could persist this state. It must still be recoverable.
        await engine.repository.mutateStep(runId, step.stepId, row => ({ ...row, status: 'skipped' }))
        continue
      }
      await engine.runService.reportStep({
        sessionId: SESSION_A, runId, executionToken: engine.repository.getRun(runId)?.executionToken, stepId: step.stepId, action,
        error: action === 'failed' ? { code: 'TEST', message: '需要人工核对' } : undefined,
      })
    }
    await engine.runService.finish({ sessionId: SESSION_A, runId, executionToken: engine.repository.getRun(runId)?.executionToken, status: 'failed' })
    const sourceUrl = `/run?session=${SESSION_A}&runId=${runId}`
    const response = await call(routes, sourceUrl)
    const plan = response.body.resumePreview as { previewVersion: string }
    expect(response.body.resumePreview).toMatchObject({
      canResume: true, needsConfirmation: true,
      carriedSteps: [{ status: 'completed' }],
      pendingSteps: [{ stepId: second!.stepId, status: 'skipped' }, { stepId: third!.stepId, status: 'failed' }],
      riskyStepIds: [third!.stepId],
    })
    expect(engine.repository.listRuns()).toHaveLength(1)
    const post = (extra: Record<string, unknown>) => call(routes, '/action', {
      method: 'POST', body: {
        session: SESSION_A, taskId, runId, action: 'resume-run',
        previewVersion: plan.previewVersion, requestId: 'recovery-request-001', ...extra,
      },
    })
    expect((await post({})).body).toMatchObject({ error: { code: 'TASK_PERMISSION_DENIED' } })
    expect((await post({ session: SESSION_B, confirmation: '核对完成' })).body).toMatchObject({
      error: { code: 'TASK_RUN_NOT_FOUND' },
    })
    const [a, b] = await Promise.all([post({ confirmation: '核对完成' }), post({ confirmation: '核对完成' })])
    expect(a.body).toMatchObject({ success: true, status: 'queued', resumesRunId: runId })
    expect(b.body).toEqual(a.body)
    const recoveredId = String(a.body.runId)
    expect(engine.repository.listRuns()).toHaveLength(2)
    expect((await post({ previewVersion: '0'.repeat(64), confirmation: '核对完成' })).body).toMatchObject({
      error: { code: 'TASK_REVISION_CONFLICT' },
    })
    const projection = (await call(routes, `/run?session=${SESSION_A}&runId=${recoveredId}`)).body
    expect(projection.run).toMatchObject({ awaitingAgent: true, status: 'queued', currentStepId: second!.stepId })
    expect(JSON.stringify(projection)).not.toContain('executionToken')
    await expect(engine.runService.reportStep({
      sessionId: SESSION_A, runId: recoveredId, stepId: third!.stepId, action: 'started',
    })).rejects.toMatchObject({ code: 'TASK_STEP_ORDER_INVALID' })
    const claims = await Promise.allSettled(Array.from({ length: 2 }, () => engine.runService.begin({
      sessionId: SESSION_A, runId: recoveredId,
    })))
    const accepted = claims.filter(claim => claim.status === 'fulfilled')
    const denied = claims.filter(claim => claim.status === 'rejected')
    expect(accepted).toHaveLength(1)
    expect(denied).toMatchObject([{ reason: { code: 'TASK_ALREADY_RUNNING' } }])
    const executionToken = accepted[0]!.value.run.executionToken!
    expect(executionToken).toBeTruthy()
    const list = await call(routes, `/tasks?session=${SESSION_A}`)
    expect(list.body.items).toMatchObject([{ lastRun: {
      runId: recoveredId, status: 'running', progress: expect.any(Number),
      requiredCompleted: expect.any(Number), requiredTotal: expect.any(Number),
      currentStepId: second!.stepId, currentStepTitle: second!.title, updatedAt: expect.any(String),
    } }])
    await expect(engine.runService.reportStep({
      sessionId: SESSION_A, runId: recoveredId, stepId: third!.stepId, action: 'started',
    })).rejects.toMatchObject({ code: 'TASK_PERMISSION_DENIED' })
    const tools = createRunTools(() => engine)
    const agent = { agent: { session: { id: SESSION_A } }, id: SESSION_A }
    const report = tools.find(tool => tool.name === 'task_step_report')!
    const finish = tools.find(tool => tool.name === 'task_run_finish')!
    for (const action of ['started', 'completed']) {
      expect(await report.execute({ runId: recoveredId, stepId: second!.stepId, action, executionToken }, agent))
        .toMatchObject({ success: true })
    }
    expect(await report.execute({
      runId: recoveredId, stepId: third!.stepId, action: 'started', executionToken,
    }, agent)).toMatchObject({ stepStatus: 'running' })
    expect(await report.execute({
      runId: recoveredId, stepId: third!.stepId, action: 'completed', executionToken,
    }, agent)).toMatchObject({ stepStatus: 'completed' })
    expect(await finish.execute({
      runId: recoveredId, status: 'failed', error: { message: '验证结束' }, executionToken,
    }, agent)).toMatchObject({ status: 'failed' })
    await engine.dispose()
  })

  it('rejects a plan made before a task was paused', async () => {
    const { routes, engine, taskId, runId } = await build()
    await engine.runService.finish({ sessionId: SESSION_A, runId, executionToken: engine.repository.getRun(runId)?.executionToken, status: 'blocked', summary: '等待确认' })
    const url = `/run?session=${SESSION_A}&runId=${runId}`
    const plan = (await call(routes, url)).body.resumePreview as { previewVersion: string }
    await engine.taskService.update({ sessionId: SESSION_A, taskId, status: 'paused', expectedRevision: 1 })
    const rejected = await call(routes, '/action', {
      method: 'POST', body: {
        session: SESSION_A, taskId, runId, action: 'resume-run',
        previewVersion: plan.previewVersion, requestId: 'recovery-request-002',
      },
    })
    expect(rejected.body).toMatchObject({ error: { code: 'TASK_REVISION_CONFLICT' } })
    expect(engine.repository.listRuns()).toHaveLength(1)
    expect((await call(routes, url)).body.resumePreview).toMatchObject({ canResume: false, reason: expect.stringContaining('暂停') })
    await engine.dispose()
  })
})


describe('board schedule tests', () => {
  it('reserves once before delivery, preserves uncertainty, and never matches an unrelated run', async () => {
    const schedule = new FakeSchedule()
    const { engine, routes, taskId, runId } = await build(schedule)
    await engine.runService.finish({ sessionId: SESSION_A, runId, executionToken: engine.repository.getRun(runId)?.executionToken, status: 'failed', error: { code: 'TEST', message: 'first run' } })
    const attached = await engine.taskService.scheduleCreate({
      sessionId: SESSION_A, taskId, timing: { kind: 'every', everySeconds: 60 },
    })
    const scheduleId = attached.scheduleId
    const expectedRevision = attached.revision
    const url = `/task?session=${SESSION_A}&taskId=${taskId}`
    const request = { session: SESSION_A, taskId, scheduleId, expectedRevision, action: 'schedule-test',
      confirmed: true, requestId: 'sched_01' }
    const post = (extra: Record<string, unknown>) => call(routes, '/action', { method: 'POST', body: { ...request, ...extra } })
    expect((await post({ confirmed: false })).status).toBe(400)
    expect((await post({ requestId: 'sched01' })).status).toBe(400)
    expect((await post({ session: SESSION_B })).status).toBe(404)
    expect((await post({ expectedRevision: expectedRevision - 1 })).body).toMatchObject({ error: { code: 'TASK_REVISION_CONFLICT' } })
    expect(schedule.calls.filter(call => call.op === 'run')).toHaveLength(0)
    const occurrenceKey = new Date(Date.now() + 1000).toISOString()
    schedule.run = async () => {
      schedule.calls.push({ op: 'run', request: { id: scheduleId } })
      return { id: scheduleId, lastDelivery: { scheduledAt: occurrenceKey, deliveredAt: occurrenceKey, targetSessionId: SESSION_A } }
    }
    await Promise.all([post({}), post({ requestId: 'different-entry-002' })])
    expect(schedule.calls.filter(call => call.op === 'run')).toHaveLength(1)
    await expect(engine.runService.start({ sessionId: SESSION_A, taskId, triggerType: 'schedule',
      scheduleId, occurrenceKey: 'different-occurrence' })).rejects.toMatchObject({ code:'TASK_PERMISSION_DENIED', retryable:false })
    const unrelated = await engine.runService.start({ sessionId: SESSION_A, taskId, triggerType: 'schedule',
      scheduleId, occurrenceKey: new Date(Date.parse(occurrenceKey)+5000).toISOString() })
    const unlinked = await call(routes, url)
    expect(unlinked.body.schedule).toMatchObject({ latestTest: { run: null, requestStatus: 'accepted', deliveredAt: occurrenceKey },
      latestScheduledRun: { runId: unrelated.run.runId } })
    await engine.runService.finish({ sessionId: SESSION_A, runId: unrelated.run.runId, executionToken: engine.repository.getRun(unrelated.run.runId)?.executionToken, status: 'failed', error: { code: 'TEST', message: 'unrelated' } })
    const matching = await engine.runService.start({ sessionId: SESSION_A, taskId, triggerType: 'schedule', scheduleId, occurrenceKey })
    const duplicate = await engine.runService.start({ sessionId: SESSION_A, taskId, triggerType: 'schedule', scheduleId, occurrenceKey })
    expect(duplicate).toMatchObject({ deduplicated: true, run: { runId: matching.run.runId } })
    expect((await call(routes, url)).body.schedule).toMatchObject({ latestTest: { run: { runId: matching.run.runId } } })
    expect(JSON.stringify((await call(routes, url)).body)).not.toContain('executionToken')
    await engine.runService.finish({ sessionId: SESSION_A, runId: matching.run.runId, executionToken: engine.repository.getRun(matching.run.runId)?.executionToken, status: 'failed',
      error: { code: 'TEST', message: 'matched run finished' } })
    expect((await post({ requestId: 'different-entry-002' })).body).toMatchObject({ requestStatus: 'accepted' })
    expect(schedule.calls.filter(call => call.op === 'run')).toHaveLength(1)
    await engine.dispose()
  })

  it('FR-104 only links a native delivery receipt to a run for the exact owner and occurrence', async () => {
    const schedule = new FakeSchedule()
    const { engine, routes } = await build(schedule)
    try {
      const task = await engine.taskService.create({ sessionId: SESSION_A, title: '原生投递回执', steps: THREE_STEPS })
      const { scheduleId } = await engine.taskService.scheduleCreate({
        sessionId: SESSION_A, taskId: task.taskId, timing: { kind: 'every', everySeconds: 60 },
      })
      const scheduledAt = new Date().toISOString()
      const live = schedule.entries.get(scheduleId)!
      const read = () => call(routes, `/task?session=${SESSION_A}&taskId=${task.taskId}`)
      schedule.entries.set(scheduleId, { ...live, lastDelivery: { scheduledAt, deliveredAt: scheduledAt, targetSessionId: SESSION_B } })
      expect((await read()).body.schedule).toMatchObject({ latestDelivery: null })
      schedule.entries.set(scheduleId, { ...live, lastDelivery: { scheduledAt, deliveredAt: scheduledAt, targetSessionId: SESSION_A } })
      expect((await read()).body.schedule).toMatchObject({ latestDelivery: { scheduledAt, deliveredAt: scheduledAt, run: null } })
      const started = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId,
        triggerType: 'schedule', scheduleId, occurrenceKey: scheduledAt.replace('Z','000000+00:00') })
      expect((await read()).body.schedule).toMatchObject({ latestDelivery: { run: { runId: started.run.runId, status: 'running' } } })
    } finally { await engine.dispose() }
  })

  it('turns a persisted in-flight test into a verifiable unknown after restart recovery', async () => {
    const { engine, taskId } = await build()
    const requestedAt = new Date().toISOString()
    const test = { testId: 'test-restart', taskId, ownerSessionId: SESSION_A, scheduleId: 'rule-restart',
      requestId: 'schedule-test-restart', requestedAt, requestStatus: 'requesting' as const }
    await engine.repository.saveScheduleTest(test)
    await engine.repository.recoverScheduleTests(90)
    expect(engine.repository.scheduleTestRows(taskId, 'rule-restart')).toEqual([{ ...test, requestStatus: 'uncertain' }])
    await engine.dispose()
  })
})

describe('run artifacts', () => {
  it('validates submissions through the tool and keeps the last successful result after a failure', async () => {
    const { routes, engine, taskId, runId } = await build()
    const tool = createRunTools(() => engine).find(tool => tool.name === 'task_run_finish')!
    const agent = { agent: { session: { id: SESSION_A } }, id: SESSION_A }
    for (const step of await engine.runService.stepsOf(runId)) {
      await engine.runService.reportStep({ sessionId: SESSION_A, runId, executionToken: engine.repository.getRun(runId)?.executionToken, stepId: step.stepId, action: 'started' })
      await engine.runService.reportStep({ sessionId: SESSION_A, runId, executionToken: engine.repository.getRun(runId)?.executionToken, stepId: step.stepId, action: 'completed' })
    }
    const submit = (artifacts: unknown[]) => tool.execute({ runId, executionToken: engine.repository.getRun(runId)?.executionToken, status: 'succeeded', summary: '完成', artifacts }, agent)
    for (const ref of ['file:///etc/passwd', 'https://user:password@example.com/a', 'https://example.com/?X-Amz-Signature=test']) {
      expect(await submit([{ kind: 'https_url', label: '无效', ref }]))
        .toMatchObject({ error: { code: 'TASK_INVALID_ARGUMENTS' } })
    }
    expect(await submit([{ kind: 'host_file', label: '路径', ref: '../report' }]))
      .toMatchObject({ error: { code: 'TASK_INVALID_ARGUMENTS' } })
    expect(engine.repository.getRun(runId)?.status).toBe('running')
    const artifact = { kind: 'https_url', label: '周报', ref: 'https://example.com/report' }
    expect(await submit([artifact, artifact])).toMatchObject({ status: 'succeeded' })
    expect(await submit([])).toMatchObject({ error: { code: 'TASK_RUN_ALREADY_FINISHED' } })
    const later = await engine.runService.start({ taskId, sessionId: SESSION_A })
    await engine.runService.finish({ sessionId: SESSION_A, runId: later.run.runId, executionToken: engine.repository.getRun(later.run.runId)?.executionToken, status: 'failed',
      error: { code: 'TEST', message: 'later run failed' } })
    expect((await call(routes, `/task?session=${SESSION_A}&taskId=${taskId}`)).body.latestSuccessfulRun)
      .toMatchObject({ runId, summary: '完成', artifacts: [artifact] })
    expect((await call(routes, `/run?session=${SESSION_A}&runId=${runId}`)).body.artifacts).toEqual([artifact])
    expect((await call(routes, `/run?session=${SESSION_B}&runId=${runId}`)).status).toBe(404)
    expect((await call(routes, `/run?session=${SESSION_A}&runId=${later.run.runId}`)).body.artifacts).toEqual([])
    await engine.dispose()
  })
})

describe('session attention', () => {
  it('keeps older failures across later runs and pages, then acknowledges only the exact session run', async () => {
    const { engine, routes, taskId, runId } = await build()
    const fail = (id: string) => engine.runService.finish({ sessionId: SESSION_A, runId: id, executionToken: engine.repository.getRun(id)?.executionToken, status: 'failed',
      error: { code: 'TEST', message: 'failure' } })
    await fail(runId)
    const second = (await engine.runService.start({ sessionId: SESSION_A, taskId })).run
    await engine.runService.finish({ sessionId: SESSION_A, runId: second.runId, executionToken: engine.repository.getRun(second.runId)?.executionToken, status: 'blocked', summary: '请补输入' })
    const path = `/attention?session=${SESSION_A}&limit=1`
    const first = await call(routes, path)
    expect(first.body).toMatchObject({ total: 2, items: [{ runId: second.runId, reason: 'blocked', canAcknowledge: false }] })
    expect((await call(routes, path + '&cursor=' + first.body.nextCursor)).body).toMatchObject({
      total: 2, items: [{ runId, reason: 'failed', canAcknowledge: true }],
    })
    expect((await call(routes, `/attention?session=${SESSION_B}`)).body).toMatchObject({ total: 0, items: [] })
    const action = { action: 'acknowledge-run-attention', session: SESSION_A, taskId, runId, reason: 'failed' }
    const post = (extra: Record<string, unknown>) => call(routes, '/action', { method: 'POST', body: { ...action, ...extra } })
    expect((await post({ session: SESSION_B })).status).toBe(404)
    expect((await post({ runId: second.runId, reason: 'blocked' })).body).toMatchObject({ error: { code: 'TASK_PERMISSION_DENIED' } })
    const original = engine.repository.getRun(runId)!
    expect((await post({})).body).toMatchObject({ runId, acknowledged: true })
    expect((await post({})).body).toMatchObject({ runId, acknowledged: true })
    expect(engine.repository.getRun(runId)).toMatchObject({ status: 'failed', error: original.error, updatedAt: original.updatedAt })
    expect((await call(routes, path)).body).toMatchObject({ total: 1 })
    const preview = engine.runService.recoveryPreview(SESSION_A, second.runId)!
    const recovery = await engine.runService.resume({ sessionId: SESSION_A, runId: second.runId,
      board: { taskId, previewVersion: preview.previewVersion, requestId: 'attention-recovery-test' } })
    expect((await call(routes, path)).body).toMatchObject({ total: 1, items: [{ recoveryRunId: recovery.run.runId }] })
    await engine.runService.begin({ sessionId: SESSION_A, runId: recovery.run.runId })
    expect((await call(routes, path)).body).toMatchObject({ total: 0, hasActiveRuns: true })
    await engine.dispose()
  })

  it('reports accurate Retry-After after a large batch write and aligns /task resumable with /run', async () => {
    const { engine, routes, taskId, runId } = await build()
    try {
      // Align /task resumable with /run once a successor recovery run exists.
      await engine.runService.finish({
        sessionId: SESSION_A, runId, executionToken: engine.repository.getRun(runId)?.executionToken,
        status: 'blocked', summary: '等待输入',
      })
      const beforeTask = await call(routes, `/task?session=${SESSION_A}&taskId=${taskId}`)
      expect((beforeTask.body.runs as Array<Record<string, unknown>>)[0]?.resumable).toBe(true)
      const preview = engine.runService.recoveryPreview(SESSION_A, runId)!
      await engine.runService.resume({
        sessionId: SESSION_A, runId,
        board: { taskId, previewVersion: preview.previewVersion, requestId: 'align-task-run-resumable' },
      })
      const afterRun = await call(routes, `/run?session=${SESSION_A}&runId=${runId}`)
      const afterTask = await call(routes, `/task?session=${SESSION_A}&taskId=${taskId}`)
      expect((afterRun.body.run as Record<string, unknown>).resumable).toBe(false)
      const sourceInTask = (afterTask.body.runs as Array<Record<string, unknown>>).find((r) => r.runId === runId)
      expect(sourceInTask?.resumable).toBe(false)

      // 50-item batch-action creates token debt; immediate follow-up write must report accurate Retry-After >= 2.
      const items = Array.from({ length: 50 }, (_, index) => ({
        taskId: `tsk_batch_${String(index).padStart(4, '0')}`,
        expectedRevision: 1,
      }))
      const batch = await call(routes, '/batch-action', {
        method: 'POST',
        body: { session: SESSION_A, action: 'pause', items },
      })
      expect(batch.status).toBe(200)
      const throttled = await call(routes, '/action', {
        method: 'POST',
        body: { session: SESSION_A, taskId, action: 'pause', expectedRevision: 1 },
      })
      expect(throttled.status).toBe(429)
      expect((throttled.body.error as { code: string }).code).toBe('TASK_RATE_LIMITED')
      expect(Number(throttled.headers['retry-after'])).toBeGreaterThanOrEqual(2)
    } finally {
      await engine.dispose()
    }
  })
})

it('E03 reviews a lost acknowledgement without resending and binds a retry to one confirmation', async () => {
  const schedule = new FakeSchedule()
  const { engine, taskId, routes } = await build(schedule)
  const now = Date.now()
  try {
    vi.setSystemTime(now)
    const rule = await engine.taskService.scheduleCreate({
      sessionId: SESSION_A,
      taskId,
      timing: { kind: 'every', everySeconds: 60 },
    })
    const body = {
      session: SESSION_A,
      taskId,
      scheduleId: rule.scheduleId,
      expectedRevision: rule.revision,
      confirmed: true,
      requestId: 'test_early_01',
    }
    const post = (extra = {}) =>
      call(routes, '/action', { method: 'POST', body: { ...body, action: 'schedule-test', ...extra } })
    const table = engine.repository.scheduleTests
    vi.spyOn(table, 'update').mockRejectedValueOnce(new Error('lost receipt'))
    await post()
    const test = engine.repository.scheduleTestRows(taskId, rule.scheduleId)[0]!
    expect(test.requestStatus).toBe('requesting')
    const review = { action: 'review-schedule-test', previousTestId: test.testId }
    vi.setSystemTime(now + 119000)
    expect((await post(review)).body).toMatchObject({ requestStatus: 'accepted', reviewToken: null })
    expect(engine.repository.scheduleTestRows(taskId, rule.scheduleId)[0]?.requestStatus).toBe('accepted')
    vi.setSystemTime(now + 120000)
    const result = await post(review)
    expect(result.body.reviewToken).toEqual(expect.any(String))
    expect(schedule.calls.filter(c => c.op === 'run')).toHaveLength(1)
    vi.setSystemTime(now + 420000)
    const expired = await post({
      previousTestId: test.testId,
      reviewToken: result.body.reviewToken,
      requestId: 'expired_token_1',
    })
    expect(expired.body).toMatchObject({ error: { code: 'TASK_REVISION_CONFLICT' } })
    expect(schedule.calls.filter(c => c.op === 'run')).toHaveLength(1)
    const fresh = await post(review)
    const send = {
      previousTestId: test.testId,
      reviewToken: fresh.body.reviewToken,
      requestId: 'second_request_1',
    }
    await post(send)
    await post(send)
    await post({ ...send, requestId: 'expired_intent_2' })
    expect(schedule.calls.filter(c => c.op === 'run')).toHaveLength(2)
  } finally {
    vi.useRealTimers()
    await engine.dispose()
  }
})

it('E03 never reissues an in-flight request at 130 seconds and does not query the host from attention', async () => {
  const schedule = new FakeSchedule()
  const { engine, routes, taskId } = await build(schedule)
  const at = Date.now()
  const delayed = Promise.withResolvers<{ id: string }>()
  try {
    vi.setSystemTime(at)
    const rule = await engine.taskService.scheduleCreate({
      sessionId: SESSION_A,
      taskId,
      timing: { kind: 'every', everySeconds: 60 },
    })
    const send = vi.spyOn(schedule, 'run').mockImplementation(() => delayed.promise)
    const body = {
      session: SESSION_A,
      taskId,
      action: 'schedule-test',
      confirmed: true,
      scheduleId: rule.scheduleId,
      expectedRevision: rule.revision,
      requestId: 'inflight_01',
    }
    const pending = call(routes, '/action', { method: 'POST', body })
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    vi.setSystemTime(at + 130000)
    const first = engine.repository.scheduleTestRows(taskId, rule.scheduleId)[0]!
    const review = await call(routes, '/action', {
      method: 'POST',
      body: { ...body, action: 'review-schedule-test', previousTestId: first.testId },
    })
    expect(review.body).toMatchObject({ error: { code: 'TASK_REVISION_CONFLICT' } })
    await call(routes, '/action', { method: 'POST', body: { ...body, requestId: 'inflight_02' } })
    expect(send).toHaveBeenCalledTimes(1)
    const reads = vi.spyOn(schedule, 'view')
    await call(routes, '/attention?scope=all&session=' + SESSION_A)
    await call(routes, '/overview?session=' + SESSION_A)
    expect(reads).not.toHaveBeenCalled()
    delayed.resolve({ id: rule.scheduleId })
    await pending
    const res = await call(routes, '/attention?scope=all&session=' + SESSION_A)
    expect((res.body.items as any[]).filter(x => x.reason === 'schedule_test_review')).toHaveLength(1)
    expect(reads).not.toHaveBeenCalled()
  } finally {
    delayed.resolve({ id: '' })
    vi.useRealTimers()
    await engine.dispose()
  }
})

it('E05 reads only owned batch snapshots with one local lookup per id', async () => {
  const schedule = new FakeSchedule()
  const { engine, routes, taskId } = await build(schedule)
  try {
    const read = vi.spyOn(schedule, 'view')
    const query = (taskIds: string[], session = SESSION_A) =>
      call(routes, '/batch-status', { method: 'POST', body: { taskIds, session } })
    expect((await query([taskId, taskId])).status).toBe(400)
    const result = await query([taskId, 'tsk_missing'])
    expect(result.body.items).toMatchObject([
      { taskId, current: { revision: 1, status: 'active', tags: [] }, scheduleReviewRequired: false },
      { taskId: 'tsk_missing', current: null },
    ])
    expect(JSON.stringify(result.body)).not.toContain('title')
    expect((await query([taskId], SESSION_B)).body.items).toEqual([
      { taskId, current: null, scheduleReviewRequired: false },
    ])
    expect(read).not.toHaveBeenCalled()
    const conflict = await call(routes, '/batch-action', {
      method: 'POST',
      body: { session: SESSION_A, action: 'pause', items: [{ taskId, expectedRevision: 9 }] },
    })
    expect(conflict.body.items).toMatchObject([
      { taskId, success: false, current: { revision: 1 }, error: { code: 'TASK_REVISION_CONFLICT' } },
    ])
  } finally {
    await engine.dispose()
  }
})

it('E07 previews three times without writing or contacting the host', async () => {
  const schedule = new FakeSchedule()
  const { engine, routes, taskId } = await build(schedule)
  try {
    const snapshot = engine.repository.requireTask(taskId)
    const before = schedule.calls.length
    const preview = (count?: number) =>
      call(routes, '/action', {
        method: 'POST',
        body: {
          session: SESSION_A,
          taskId,
          action: 'configure-schedule',
          operation: 'preview',
          expectedRevision: snapshot.revision,
          count,
          timing: { kind: 'every', everySeconds: 60 },
        },
      })
    expect((await preview()).body.occurrences).toHaveLength(1)
    expect((await preview(3)).body.occurrences).toHaveLength(3)
    expect((await preview(4)).status).toBe(400)
    expect((await preview(1.5)).status).toBe(400)
    expect(schedule.calls.length).toBe(before)
    expect(engine.repository.requireTask(taskId)).toEqual(snapshot)
  } finally {
    await engine.dispose()
  }
})

it.each(['missing', 'rpc', 'foreign'])('E03 disables tests when the host rule is %s', async kind => {
  const schedule = new FakeSchedule()
  const { engine, taskId, routes } = await build(schedule)
  try {
    const { scheduleId, revision } = await engine.taskService.scheduleCreate({
      sessionId: SESSION_A,
      taskId,
      timing: { kind: 'every', everySeconds: 60 },
    })
    const live = schedule.entries.get(scheduleId)!
    if (kind === 'missing') schedule.entries.delete(scheduleId)
    if (kind === 'foreign')
      schedule.entries.set(scheduleId, { ...live, target: { kind: 'session', sessionId: SESSION_B } })
    if (kind === 'rpc') vi.spyOn(schedule, 'view').mockRejectedValue(new Error('rpc'))
    const detail = await call(routes, `/task?session=${SESSION_A}&taskId=${taskId}`)
    expect(detail.body.schedule).toMatchObject({
      hostStatus: kind === 'missing' ? 'missing' : 'unverified',
      canTest: false,
      latestDelivery: null,
    })
    expect(JSON.stringify(detail.body)).not.toContain(SESSION_B)
    const response = await call(routes, '/action', {
      method: 'POST',
      body: {
        session: SESSION_A,
        taskId,
        scheduleId,
        action: 'schedule-test',
        expectedRevision: revision,
        requestId: 'test_host_00',
        confirmed: true,
      },
    })
    expect(response.status).toBe(403)
    expect(schedule.calls.filter(c => c.op === 'run')).toHaveLength(0)
  } finally {
    await engine.dispose()
  }
})

it('keeps a 50-item batch check and one reviewed retry available during write throttling', async () => {
  const { engine, routes, taskId } = await build()
  const post = (path: string, body: object) => call(routes, path, { method: 'POST', body: { session: SESSION_A, ...body } })
  try {
    const taskIds = [taskId, ...Array.from({ length: 49 }, (_, i) => 'tsk_other_' + i)]
    const items = taskIds.map(taskId => ({ taskId, expectedRevision: 10 }))
    expect((await post('/batch-action', { action: 'set-tags', tags: ['ops'], items })).status).toBe(200)
    expect((await post('/batch-status', { taskIds })).status).toBe(200)
    const one = { action: 'set-tags', items: [{ taskId, expectedRevision: 1 }], tags: ['ops'] }
    expect((await post('/batch-action', one)).status).toBe(200)
    expect((await post('/batch-action', one)).status).toBe(429)
  } finally { await engine.dispose() }
})

it('retains a confirmed rejection on review after receipt persistence failed', async () => {
  const schedule = new FakeSchedule()
  const { engine, taskId, routes } = await build(schedule)
  try {
    const rule = await engine.taskService.scheduleCreate({ sessionId: SESSION_A, taskId, timing: { kind: 'every', everySeconds: 60 } })
    const base = { session: SESSION_A, taskId, scheduleId: rule.scheduleId, expectedRevision: rule.revision, confirmed: true }
    vi.spyOn(schedule, 'run').mockResolvedValueOnce({ id: rule.scheduleId, code: 'schedule_not_found' })
    vi.spyOn(engine.repository.scheduleTests, 'update').mockRejectedValueOnce(new Error('lost receipt'))
    await call(routes, '/action', { method: 'POST', body: { ...base, action: 'schedule-test', requestId: 'audit_reject_1' } })
    const [test] = engine.repository.scheduleTestRows(taskId, rule.scheduleId)
    const response = await call(routes, '/action', { method: 'POST', body: {
      ...base, action: 'review-schedule-test', previousTestId: test!.testId,
    } })
    expect(response.body).toMatchObject({ requestStatus: 'rejected', reviewToken: null })
    expect(schedule.run).toHaveBeenCalledTimes(1)
  } finally { await engine.dispose() }
})

it('scopes review dismissal to the latest test without reissuing or erasing its state', async () => {
  const schedule = new FakeSchedule()
  const { engine, taskId, routes } = await build(schedule)
  try {
    const rule = await engine.taskService.scheduleCreate({ sessionId: SESSION_A, taskId, timing: { kind: 'every', everySeconds: 60 } })
    const base = { session: SESSION_A, taskId, scheduleId: rule.scheduleId, expectedRevision: rule.revision, confirmed: true }
    const post = (extra: object) => call(routes, '/action', { method: 'POST', body: { ...base, ...extra } })
    const first = await post({ action: 'schedule-test', requestId: 'audit_test_1' })
    vi.setSystemTime(Date.now() + 130000)
    const pending = async () => JSON.stringify((await call(routes, '/attention?session=' + SESSION_A + '&scope=all')).body)
    expect(await pending()).toContain('schedule_test_review')
    const dismiss = { action: 'dismiss-schedule-test', previousTestId: first.body.testId }
    expect((await post({ ...dismiss, session: SESSION_B })).status).toBe(404)
    expect((await post({ ...dismiss, expectedRevision: rule.revision - 1 })).status).toBe(409)
    expect((await post(dismiss)).status).toBe(200)
    expect(await pending()).not.toContain('schedule_test_review')
    const [test] = engine.repository.scheduleTestRows(taskId, rule.scheduleId)
    expect(test?.requestStatus).toBe('accepted')
    expect(test?.dismissedAt).toBeTruthy()
    expect(schedule.calls.filter(c => c.op === 'run')).toHaveLength(1)
  } finally { vi.useRealTimers(); await engine.dispose() }
})

it('previews an unsaved schedule with the same validation and no task, host call or write', async () => {
  const schedule = new FakeSchedule()
  const {engine, routes} = await build(schedule)
  try {
    const before = engine.taskService.list({sessionId:SESSION_A})
    const calls = schedule.calls.length
    const preview = (timing:unknown, count=3) => call(routes,'/action',{method:'POST',
      body:{action:'preview-draft',session:SESSION_A,timing,count}})
    expect((await preview({kind:'every',everySeconds:3600})).body.occurrences).toHaveLength(3)
    expect((await preview({kind:'every',everySeconds:45})).status).toBe(400)
    expect((await preview({kind:'rrule',rrule:'RRULE:FREQ=DAILY'})).status).toBe(400)
    expect((await preview({kind:'every',everySeconds:60},4)).status).toBe(400)
    expect(schedule.calls.length).toBe(calls)
    expect(engine.taskService.list({sessionId:SESSION_A})).toEqual(before)
  } finally { await engine.dispose() }
})

it('isolates both schedule previews from a full write bucket and limits previews separately', async () => {
  const { routes, taskId, engine } = await build()
  const post = (path: string, body: object) => call(routes, path, { method: 'POST', body: { session: SESSION_A, ...body } })
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1)
  try {
    const items = Array.from({ length: 50 }, (_, i) => ({ taskId: 'tsk_other_' + i, expectedRevision: 1 }))
    expect((await post('/batch-action', { action: 'pause', items })).status).toBe(200)
    const preview = { timing: { kind: 'every', everySeconds: 90 }, count: 3, action: 'preview-draft' }
    expect((await post('/action', preview)).body.occurrences).toHaveLength(3)
    const saved = { ...preview, action: 'configure-schedule', operation: 'preview', taskId, expectedRevision: 1 }
    expect((await post('/action', saved)).body.occurrences).toHaveLength(3)
    expect((await post('/action', { ...saved, operation: 'create' })).status).toBe(429)
    for (let i = 2; i < 30; i++) expect((await post('/action', preview)).status).toBe(200)
    expect(await post('/action', preview)).toMatchObject({ status: 429, body: { error: { message: expect.stringContaining('预览') } } })
  } finally { clock.mockRestore(); await engine.dispose() }
})

it('allows one reviewed retry per original item even after repeated status checks', async () => {
  const { routes, engine } = await build()
  const post = (path: string, body: object) => call(routes, path, { method: 'POST', body: { session: SESSION_A, ...body } })
  const ids: string[] = []
  const clock = vi.spyOn(performance, 'now').mockReturnValue(2)
  try {
    for (let i = 0; i < 50; i++) {
      const { taskId } = await engine.taskService.create({ sessionId: SESSION_A, title: '批量测试' + i, steps: THREE_STEPS })
      ids.push(taskId)
      if (i < 2) await engine.taskService.update({ taskId, sessionId: SESSION_A, expectedRevision: 1, favorite: true })
    }
    const batch = { action: 'set-tags', tags: ['ops'], items: ids.map(taskId => ({ taskId, expectedRevision: 1 })) }
    const result = await post('/batch-action', batch)
    expect(result.body.items.filter((i: any) => i.error?.code === 'TASK_REVISION_CONFLICT')).toHaveLength(2)
    const check = () => post('/batch-status', { taskIds: ids.slice(0, 2) })
    expect((await check()).status).toBe(200)
    const retry = (n: number, expectedRevision: number) =>
      post('/batch-action', { ...batch, items: [{ taskId: ids[n], expectedRevision }] })
    expect((await retry(0, 1)).status).toBe(429)
    expect((await retry(0, 2)).status).toBe(200)
    expect((await check()).status).toBe(200)
    expect((await retry(0, 3)).status).toBe(429)
    expect((await retry(1, 2)).status).toBe(200)
    expect((await check()).status).toBe(200)
    expect((await retry(0, 3)).status).toBe(429)
    expect((await retry(2, 2)).status).toBe(429)
  } finally { clock.mockRestore(); await engine.dispose() }
})

it('returns an empty page when the tag query exceeds the write limit', async () => {
  const { routes, engine } = await build()
  try {
    expect(await call(routes, '/tasks?session=' + SESSION_A + '&tag=' + 'x'.repeat(21)))
      .toMatchObject({ status: 200, body: { items: [] } })
  } finally { await engine.dispose() }
})

describe('P0+P1 task center APIs', () => {
  const postJson = (routes: Parameters<typeof call>[0], path: string, body: unknown) =>
    call(routes, path, { method: 'POST', body })

  it('REQ-01 supports lightweight overview summary=1', async () => {
    const { routes, engine, taskId } = await build()
    try {
      const summary = await call(routes, `/overview?session=${SESSION_A}&timeZone=UTC&summary=1`)
      expect(summary.status).toBe(200)
      expect(summary.body.counts).toMatchObject({ running: 1, queued: 0 })
      expect(summary.body.hasActiveRuns).toBe(true)
      expect(taskId).toBeTruthy()
    } finally {
      await engine.dispose()
    }
  })

  it('REQ-02 validates runtimeInputs, preserves requestId conflict check, and blocks schedule without defaults', async () => {
    const { routes, engine } = await build()
    try {
      const created = await postJson(routes, '/task-create', {
        session: SESSION_A,
        requestId: 'req_inputs_001',
        title: '带参数巡检',
        inputs: [
          { key: 'target', label: '目标文件', required: true },
          { key: 'note', label: '补充说明', required: false, defaultValue: '默认备注' },
        ],
        steps: [{ title: '检查', instruction: '检查 {{target}}，备注：{{note}}', required: true }],
      })
      expect(created.status).toBe(200)
      const taskId = String(created.body.taskId)

      const schedFail = await postJson(routes, '/action', {
        session: SESSION_A,
        taskId,
        action: 'configure-schedule',
        operation: 'create',
        expectedRevision: 1,
        timing: { kind: 'daily', hour: 9, minute: 0, timeZone: 'Asia/Shanghai' },
      })
      expect(schedFail.status).toBe(400)
      expect((schedFail.body.error as Record<string, unknown>).code).toBe('TASK_INVALID_ARGUMENTS')

      const missing = await postJson(routes, '/action', {
        session: SESSION_A,
        taskId,
        action: 'start-run',
        expectedRevision: 1,
        requestId: 'req_run_missing_01',
      })
      expect(missing.status).toBe(400)
      expect((missing.body.error as Record<string, unknown>).code).toBe('TASK_INVALID_ARGUMENTS')

      const unknown = await postJson(routes, '/action', {
        session: SESSION_A,
        taskId,
        action: 'start-run',
        expectedRevision: 1,
        requestId: 'req_run_unknown_01',
        runtimeInputs: { target: 'a.ts', extra: 'x' },
      })
      expect(unknown.status).toBe(400)

      const started = await postJson(routes, '/action', {
        session: SESSION_A,
        taskId,
        action: 'start-run',
        expectedRevision: 1,
        requestId: 'req_run_ok_0001',
        runtimeInputs: { target: 'README.md' },
      })
      expect(started.status).toBe(200)
      const runId = String(started.body.runId)

      const conflict = await postJson(routes, '/action', {
        session: SESSION_A,
        taskId,
        action: 'start-run',
        expectedRevision: 1,
        requestId: 'req_run_ok_0001',
        runtimeInputs: { target: 'CHANGELOG.md' },
      })
      expect((conflict.body.error as Record<string, unknown>).code).toBe('TASK_REQUEST_CONFLICT')

      const runDetail = await call(routes, `/run?session=${SESSION_A}&runId=${runId}`)
      expect(runDetail.status).toBe(200)
      expect((runDetail.body.run as Record<string, unknown>).runtimeInputs).toEqual({
        target: 'README.md',
        note: '默认备注',
      })
      expect(String(((started.body.dispatch as Record<string, unknown>).manualPrompt) ?? '')).toContain('README.md')
    } finally {
      await engine.dispose()
    }
  })

  it('REQ-03 imports valid templates with fresh stepIds and isolates invalid rows', async () => {
    const { routes, engine } = await build()
    try {
      const res = await postJson(routes, '/task-import', {
        session: SESSION_A,
        tasks: [
          {
            title: '导入任务A',
            ownerSessionId: SESSION_B,
            tags: ['import'],
            steps: [{ stepId: 'old_step_1', title: '步骤1', instruction: '做事', required: true }],
          },
          { title: 'x', steps: [] },
          {
            title: '导入任务B',
            steps: [{ title: '步骤1', instruction: '做事2', required: true }],
          },
        ],
      })
      expect(res.status).toBe(200)
      const items = res.body.items as Array<Record<string, unknown>>
      expect(items).toHaveLength(3)
      expect(items[0]!.success).toBe(true)
      expect(items[1]!.success).toBe(false)
      expect(items[2]!.success).toBe(true)
      const imported = engine.repository.requireOwnedTask(String(items[0]!.taskId), SESSION_A)
      expect(imported.ownerSessionId).toBe(SESSION_A)
      expect(imported.steps[0]!.stepId).not.toBe('old_step_1')
    } finally {
      await engine.dispose()
    }
  })

  it('REQ-06 supports batch add-tags and remove-tags with case-insensitive dedupe', async () => {
    const { routes, engine, taskId } = await build()
    try {
      const second = await engine.taskService.create({
        sessionId: SESSION_A,
        title: '第二任务',
        tags: ['Alpha'],
        steps: [{ title: '步骤', instruction: '说明', required: true }],
      })
      await engine.taskService.update({ sessionId: SESSION_A, taskId, expectedRevision: 1, tags: ['Beta'] })
      const added = await postJson(routes, '/batch-action', {
        session: SESSION_A,
        action: 'add-tags',
        tags: ['alpha', 'Q4'],
        items: [
          { taskId, expectedRevision: 2 },
          { taskId: second.taskId, expectedRevision: 1 },
        ],
      })
      expect(added.status).toBe(200)
      expect(engine.repository.requireOwnedTask(taskId, SESSION_A).tags).toEqual(['Beta', 'alpha', 'Q4'])
      expect(engine.repository.requireOwnedTask(second.taskId, SESSION_A).tags).toEqual(['Alpha', 'Q4'])

      const removed = await postJson(routes, '/batch-action', {
        session: SESSION_A,
        action: 'remove-tags',
        tags: ['ALPHA'],
        items: [
          { taskId, expectedRevision: 3 },
          { taskId: second.taskId, expectedRevision: 2 },
        ],
      })
      expect(removed.status).toBe(200)
      expect(engine.repository.requireOwnedTask(taskId, SESSION_A).tags).toEqual(['Beta', 'Q4'])
      expect(engine.repository.requireOwnedTask(second.taskId, SESSION_A).tags).toEqual(['Q4'])
    } finally {
      await engine.dispose()
    }
  })

  it('REQ-11 computes task health summary from recent runs', async () => {
    const { routes, engine } = await build()
    try {
      const fresh = await engine.taskService.create({
        sessionId: SESSION_A,
        title: '健康度测试任务',
        steps: [{ title: '步骤', instruction: '说明', required: true }],
      })
      const empty = await call(routes, `/task?session=${SESSION_A}&taskId=${fresh.taskId}`)
      expect(empty.body.health).toEqual({
        sampleCount: 0,
        terminalCount: 0,
        successRate: null,
        avgExecutionMs: null,
        consecutiveFailures: 0,
      })
      const run1 = await engine.runService.start({ sessionId: SESSION_A, taskId: fresh.taskId })
      await engine.runService.reportStep({ sessionId: SESSION_A, runId: run1.run.runId, stepId: run1.steps[0]!.stepId, action: 'started', executionToken: run1.run.executionToken })
      await engine.runService.reportStep({ sessionId: SESSION_A, runId: run1.run.runId, stepId: run1.steps[0]!.stepId, action: 'completed', summary: 'ok', executionToken: run1.run.executionToken })
      await engine.runService.finish({ sessionId: SESSION_A, runId: run1.run.runId, status: 'succeeded', summary: 'done', executionToken: run1.run.executionToken })

      const detail = await call(routes, `/task?session=${SESSION_A}&taskId=${fresh.taskId}`)
      expect(detail.body.health).toMatchObject({
        sampleCount: 1,
        terminalCount: 1,
        successRate: 100,
        consecutiveFailures: 0,
      })
    } finally {
      await engine.dispose()
    }
  })
})
