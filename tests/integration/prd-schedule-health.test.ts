import { afterEach, describe, expect, it, vi } from 'vitest'
import { engineOf } from '../../src/index.js'
import { boardAttention } from '../../src/services/board-center.js'
import { runHealth } from '../../src/domain/state.js'
import { createHarness, errorCode, expectOk, SESSION_A, THREE_STEPS } from '../helpers/harness.js'

const start = new Date('2026-12-11T09:00:00.000Z')
const at = (minutes: number) => new Date(start.getTime() + minutes * 60000)
afterEach(() => vi.useRealTimers())

describe('PRD scheduled occurrence and claim timing', () => {
  it('does not start a first delivery while paused or before the most recent managed resume', async () => {
    vi.setSystemTime(start)
    const h = createHarness()
    try {
      const task = expectOk(await h.call('task_create', SESSION_A, { title: '定时交付核对', steps: THREE_STEPS }))
      const schedule = (action: string) => h.call('task_schedule', SESSION_A, {
        taskId: task.taskId, action, ...(action === 'create' ? { timing: { kind: 'every', everySeconds: 60 } } : {}),
      })
      const rule = expectOk(await schedule('create'))
      const deliver = (minutes: number) => h.call('task_run_begin', SESSION_A, {
        taskId: task.taskId,
        scheduleId: rule.scheduleId,
        occurrenceKey: at(minutes).toISOString(),
      })
      vi.setSystemTime(at(2))
      expectOk(await schedule('pause'))
      expect(errorCode(await deliver(1))).toBe('TASK_PERMISSION_DENIED')
      vi.setSystemTime(at(4))
      expectOk(await schedule('resume'))
      expect(errorCode(await deliver(3))).toBe('TASK_PERMISSION_DENIED')
      const first = expectOk(await deliver(5))
      expect(first.status).toBe('running')
      expectOk(await schedule('pause'))
      expect(expectOk(await deliver(5))).toMatchObject({ runId: first.runId, deduplicated: true })
      expect(errorCode(await deliver(6))).toBe('TASK_PERMISSION_DENIED')
    } finally { await h.dispose() }
  })

  it('applies the same occurrence boundary when changing task status re-enables its rule', async () => {
    vi.setSystemTime(start)
    const h = createHarness()
    try {
      const task = expectOk(await h.call('task_create', SESSION_A, { title: '任务暂停核对', steps: THREE_STEPS }))
      const rule = expectOk(await h.call('task_schedule', SESSION_A, {
        taskId: task.taskId, action: 'create', timing: { kind: 'every', everySeconds: 60 },
      }))
      const engine = engineOf(h.ctx)!
      const input = { sessionId: SESSION_A, taskId: String(task.taskId) }
      vi.setSystemTime(at(2))
      const paused = await engine.taskService.update({ ...input, status: 'paused',
        expectedRevision: engine.repository.getTask(input.taskId)!.revision })
      vi.setSystemTime(at(4))
      await engine.taskService.update({ ...input, status: 'active', expectedRevision: paused.revision })
      const call = (minutes: number) => h.call('task_run_begin', SESSION_A,
        { taskId: task.taskId, scheduleId: rule.scheduleId, occurrenceKey: at(minutes).toISOString() })
      expect(errorCode(await call(3))).toBe('TASK_PERMISSION_DENIED')
      expect(expectOk(await call(5)).status).toBe('running')
    } finally { await h.dispose() }
  })

  it('refreshes acceptOccurrencesFrom when resuming a paused task whose schedule is already active', async () => {
    vi.setSystemTime(start)
    const h = createHarness()
    try {
      const task = expectOk(await h.call('task_create', SESSION_A, { title: '先恢复规则再恢复任务', steps: THREE_STEPS }))
      const rule = expectOk(await h.call('task_schedule', SESSION_A, {
        taskId: task.taskId, action: 'create', timing: { kind: 'every', everySeconds: 60 },
      }))
      const engine = engineOf(h.ctx)!
      const input = { sessionId: SESSION_A, taskId: String(task.taskId) }
      vi.setSystemTime(at(2))
      const paused = await engine.taskService.update({ ...input, status: 'paused',
        expectedRevision: engine.repository.getTask(input.taskId)!.revision })
      vi.setSystemTime(at(3))
      const { task: scheduleResumed } = await engine.taskService.scheduleSetActive({ ...input, active: true })
      expect(scheduleResumed.status).toBe('paused')
      expect(scheduleResumed.scheduleRef?.state).toBe('active')
      expect(scheduleResumed.revision).toBe(paused.revision + 1)
      vi.setSystemTime(at(5))
      await engine.taskService.update({ ...input, status: 'active', expectedRevision: scheduleResumed.revision })
      const deliver = (minutes: number) => h.call('task_run_begin', SESSION_A,
        { taskId: task.taskId, scheduleId: rule.scheduleId, occurrenceKey: at(minutes).toISOString() })
      expect(errorCode(await deliver(4))).toBe('TASK_PERMISSION_DENIED')
      expect(expectOk(await deliver(6)).status).toBe('running')
    } finally { await h.dispose() }
  })

  it('keeps deletion durable after journal pruning without banning other explicit occurrences', async () => {
    vi.setSystemTime(start)
    const h = createHarness()
    try {
      const task = expectOk(await h.call('task_create', SESSION_A, { title: '删除规则核对', steps: THREE_STEPS }))
      const rule = expectOk(await h.call('task_schedule', SESSION_A, {
        taskId: task.taskId, action: 'create', timing: { kind: 'every', everySeconds: 60 },
      }))
      vi.setSystemTime(at(2))
      expectOk(await h.call('task_schedule', SESSION_A, { taskId: task.taskId, action: 'delete' }))
      const engine = engineOf(h.ctx)!
      vi.setSystemTime(at(91 * 1440))
      await engine.repository.pruneScheduleOps(90)
      expect(engine.repository.listScheduleOps(String(task.taskId))).toEqual([])
      const args = { taskId: task.taskId, occurrenceKey: at(1).toISOString() }
      expect(errorCode(await h.call('task_run_begin', SESSION_A, { ...args, scheduleId: rule.scheduleId }))).toBe('TASK_PERMISSION_DENIED')
      expect(expectOk(await h.call('task_run_begin', SESSION_A, { ...args, scheduleId: 'explicit-external' })))
        .toMatchObject({ status: 'running', scheduleId: 'explicit-external' })
    } finally { await h.dispose() }
  })

  it.each([500, 501])('preserves %i older deletions across journal cleanup', async (count) => {
    vi.setSystemTime(start)
    const h = createHarness()
    try {
      const task = expectOk(await h.call('task_create', SESSION_A, { title: '历史规则核对', steps: THREE_STEPS }))
      const engine = engineOf(h.ctx)!
      const taskId = String(task.taskId)
      const older = Array.from({ length: count }, (_, index) => 'retired_' + index)
      await engine.repository.mutateTask(taskId, undefined, row => ({ ...row, retiredScheduleIds: older }))
      const rule = expectOk(await h.call('task_schedule', SESSION_A, {
        taskId, action: 'create', timing: { kind: 'every', everySeconds: 60 },
      }))
      expectOk(await h.call('task_schedule', SESSION_A, { taskId, action: 'delete' }))
      vi.setSystemTime(at(91 * 1440))
      await engine.repository.pruneScheduleOps(90)
      for (const scheduleId of [older[0], older.at(-1), rule.scheduleId]) {
        const delivery = await h.call('task_run_begin', SESSION_A, { taskId, scheduleId, occurrenceKey: at(1).toISOString() })
        expect(errorCode(delivery)).toBe('TASK_PERMISSION_DENIED')
      }
    } finally { await h.dispose() }
  })

  it('separates queue attention from executor health and runtime budget', async () => {
    vi.setSystemTime(start)
    const h = createHarness()
    try {
      const task = expectOk(await h.call('task_create', SESSION_A, { title: '运行计时核对', steps: THREE_STEPS }))
      const engine = engineOf(h.ctx)!
      const limits = { timeoutMinutes: 60, staleMinutes: 30 }
      const request = { sessionId: SESSION_A, taskId: String(task.taskId) }
      const initial = await engine.runService.start({ ...request, defer: true })
      vi.setSystemTime(at(29))
      expect(boardAttention(engine, SESSION_A, 10).items).toContainEqual(expect.objectContaining({ reason: 'queued' }))
      const claimed = await engine.runService.begin({ sessionId: SESSION_A, runId: initial.run.runId })
      for (const minute of [48, 61]) {
        vi.setSystemTime(at(minute))
        await engine.runService.heartbeat({ sessionId: SESSION_A, runId: claimed.run.runId, executionToken: claimed.run.executionToken })
      }
      const running = engine.repository.getRun(claimed.run.runId)!
      expect(runHealth(running, at(61), limits).health).toBe('normal')

      const secondTask = expectOk(await h.call('task_create', SESSION_A, { title: '排队过期核对', steps: THREE_STEPS }))
      const second = await engine.runService.start({ ...request, taskId: String(secondTask.taskId), defer: true })
      vi.setSystemTime(at(92))
      expect(boardAttention(engine, SESSION_A, 10).items).toContainEqual(expect.objectContaining({ runId: second.run.runId, reason: 'claim_expired' }))
      expect(await engine.runService.expireQueuedRuns(SESSION_A)).toBe(1)
      expect(engine.repository.getRun(second.run.runId)).toMatchObject({ status: 'interrupted', interruptionReason: 'claim_expired' })
    } finally { await h.dispose() }
  })
})
