import { describe, expect, it, vi } from 'vitest'

import { configRefs } from '../../src/config.js'
import { TaskEngine } from '../../src/services/engine.js'
import { FakeDomainFacility, FakeSchedule } from '../helpers/fakes.js'
import { SESSION_A as sessionId, SESSION_B, THREE_STEPS } from '../helpers/harness.js'

const day = 86_400_000

/** Same durable domain and controlled clock across plugin reloads. */
async function setup(status: 'blocked' | 'failed' = 'blocked') {
  let now = Date.parse('2026-01-01T00:00:00Z')
  const storageDomain = new FakeDomainFacility()
  const open = async () => {
    const engine = new TaskEngine({
      storageDomain,
      schedule: new FakeSchedule(),
      emit: () => undefined,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      inject: () => undefined,
      effect: () => undefined,
    }, configRefs({ staleRunAfterMinutes: 1, historyRetentionDays: 90 }), () => new Date(now).toISOString())
    await engine.ready
    return engine
  }
  const engine = await open()
  const { taskId } = await engine.taskService.create({ sessionId, title: '恢复防重', steps: [{ ...THREE_STEPS[0]! }] })
  const { run } = await engine.runService.start({ sessionId, taskId })
  const { runId, executionToken } = run
  const { run: source } = await engine.runService.finish({
    sessionId, runId, executionToken, status, summary: '等待输入',
    error: status === 'failed' ? { code: 'NO_INPUT', message: '缺少输入' } : undefined,
  })
  const preview = engine.runService.recoveryPreview(sessionId, runId)!
  const request = (requestId: string, previewVersion = preview.previewVersion) => ({
    sessionId, runId, board: { taskId, requestId, previewVersion },
  })
  return { engine, open, source, taskId, runId, preview, request, advance: (ms: number) => { now += ms } }
}

async function complete(engine: TaskEngine, runId: string) {
  const { run, steps } = await engine.runService.begin({ sessionId, runId })
  const input = { sessionId, runId, executionToken: run.executionToken, stepId: steps[0]!.stepId }
  await engine.runService.reportStep({ ...input, action: 'started' })
  await engine.runService.reportStep({ ...input, action: 'completed', summary: '检查完成' })
  await engine.runService.finish({ ...input, status: 'succeeded' })
}

describe('FR-206 · one execution per recovery intent', () => {
  it('coalesces two tabs, including after success, without resetting completed steps', async () => {
    const { engine, source, runId, request, preview } = await setup()
    const runs = engine.runService
    const [first, replay] = await Promise.all([runs.resume(request('recovery-a')), runs.resume(request('recovery-b'))])
    const next = first.run.runId
    expect(replay).toMatchObject({ deduplicated: true, run: { runId: next, status: 'queued' } })
    expect(runs.attentionPage(sessionId, 10).items).toMatchObject([{ runId, recoveryRunId: next }])
    await complete(engine, next)
    expect(runs.attentionPage(sessionId, 10).total).toBe(0)
    expect(runs.recoveryPreview(sessionId, runId)).toMatchObject({
      canResume: false, recoveryRunId: next, previewVersion: expect.not.stringMatching(preview.previewVersion),
    })
    await expect(runs.resume(request('recovery-c'))).resolves.toMatchObject({
      deduplicated: true, run: { runId: next, status: 'succeeded' }, steps: [{ status: 'completed' }],
    })
    await expect(runs.resume({ ...request('recovery-d'), sessionId: SESSION_B })).rejects.toMatchObject({ code: 'TASK_RUN_NOT_FOUND' })
    await expect(runs.resume({ sessionId, runId })).rejects.toMatchObject({ code: 'TASK_REVISION_CONFLICT', relatedRunId: next })
    expect(engine.repository.getRun(runId)).toEqual(source)
    expect(engine.repository.listRuns()).toHaveLength(2)
    await engine.dispose()
  })

  it('keeps the source resolved after pruning and a second restart, even on the original request ID', async () => {
    const { engine, open, runId, source, request, advance } = await setup()
    const next = (await engine.runService.resume(request('recovery-first'))).run.runId
    await complete(engine, next)
    await engine.dispose()
    advance(91 * day)
    const pruned = await open()
    expect(pruned.repository.getRun(next)).toBeUndefined()
    expect(pruned.repository.getRun(runId)).toEqual({ ...source, recoveryCheckpoint: { runId: next, claimed: true } })
    await pruned.dispose()
    const restarted = await open()
    const runs = restarted.runService
    expect(runs.attentionPage(sessionId, 10).total).toBe(0)
    expect(runs.recoveryPreview(sessionId, runId)).toMatchObject({ canResume: false, reason: expect.stringContaining('清理') })
    for (const id of ['recovery-first', 'recovery-other']) {
      await expect(runs.resume(request(id))).rejects.toMatchObject({ code: 'TASK_REVISION_CONFLICT', relatedRunId: next })
    }
    expect(restarted.repository.listRuns()).toHaveLength(1)
    expect(restarted.repository.listActiveRuns()).toHaveLength(0)
    await restarted.dispose()
  })

  it('keeps all successor evidence if checkpointing fails and repairs it at next startup', async () => {
    const { engine, open, runId, request, advance } = await setup()
    const next = (await engine.runService.resume(request('recovery-first'))).run.runId
    await complete(engine, next)
    // A legacy completed run may have neither claimedAt nor heartbeat.
    await engine.repository.runs.update(next, row => ({ ...row, claimedAt: undefined, lastHeartbeatAt: undefined }))
    advance(91 * day)
    const write = vi.spyOn(engine.repository.runs, 'update').mockRejectedValueOnce(new Error('写入失败'))
    await expect(engine.runService.prune()).rejects.toMatchObject({ code: 'TASK_STORAGE_ERROR' })
    write.mockRestore()
    expect(engine.repository.listSteps(next)).toMatchObject([{ status: 'completed' }])
    expect(engine.runService.recoveryPreview(sessionId, runId)?.canResume).toBe(false)
    await expect(engine.runService.resume(request('recovery-other'))).resolves.toMatchObject({ deduplicated: true, run: { runId: next } })
    await engine.dispose()
    const repaired = await open()
    expect(repaired.repository.getRun(next)).toBeUndefined()
    expect(repaired.runService.recoveryPreview(sessionId, runId)?.canResume).toBe(false)
    await repaired.dispose()
  })

  it.each(['cancel', 'expire'])('allows a fresh preview after unclaimed %s without opening a second branch', async mode => {
    const { engine, runId, taskId, request, advance, preview } = await setup()
    const runs = engine.runService
    const next = (await runs.resume(request('recovery-first'))).run.runId
    if (mode === 'cancel') await runs.cancelQueued(sessionId, taskId, next)
    else {
      advance(120_000)
      expect(await runs.expireQueuedRuns(sessionId)).toBe(1)
      expect(runs.recoveryPreview(sessionId, next)?.canResume).toBe(false)
      await expect(runs.resume({ sessionId, runId: next })).rejects.toMatchObject({ code: 'TASK_REVISION_CONFLICT' })
    }
    expect(runs.attentionPage(sessionId, 10).items).toMatchObject([{ runId, recoveryRunId: null }])
    const fresh = runs.recoveryPreview(sessionId, runId)!
    expect(fresh.canResume).toBe(true)
    expect(fresh.previewVersion).not.toBe(preview.previewVersion)
    await expect(runs.resume(request('recovery-stale'))).rejects.toMatchObject({ code: 'TASK_REVISION_CONFLICT' })
    advance(91 * day)
    await runs.prune()
    expect(engine.repository.getRun(next)).toBeUndefined()
    await expect(runs.resume(request('recovery-first'))).rejects.toMatchObject({ code: 'TASK_REVISION_CONFLICT' })
    await expect(runs.resume(request('recovery-fresh', fresh.previewVersion))).resolves.toMatchObject({
      deduplicated: false, run: { status: 'queued', resumesRunId: runId },
    })
    await engine.dispose()
  })

  it('re-reads the source if pruning wins during idempotency repair', async () => {
    const { engine, taskId, runId, request, advance } = await setup()
    const { runService: runs, repository: repo } = engine
    const next = (await runs.resume(request('recovery-first'))).run.runId
    await complete(engine, next)
    advance(91 * day)
    // An orphaned reservation forces async repair while resume holds the old
    // source in memory. During that await the successor is fully pruned.
    const other = request('recovery-overlap')
    await repo.reserveIdempotency({
      taskId, key: 'board-resume:' + runId + ':' + other.board.requestId,
      ownerSessionId: sessionId, at: '2026-04-01T00:00:00Z',
    })
    const release = repo.releaseIdempotency.bind(repo)
    const repair = vi.spyOn(repo, 'releaseIdempotency').mockImplementationOnce(async (id, key) => {
      await runs.prune()
      await release(id, key)
    })
    await expect(runs.resume(other)).rejects.toMatchObject({ code: 'TASK_REVISION_CONFLICT', relatedRunId: next })
    repair.mockRestore()
    expect(repo.listRuns()).toMatchObject([{ runId, recoveryCheckpoint: { runId: next, claimed: true } }])
    await engine.dispose()
  })

  it('never offers an expired recovery copy as a new source when its parent ages out first', async () => {
    const { engine, runId, request, advance } = await setup('failed')
    const runs = engine.runService
    advance(day)
    const expired = (await runs.resume(request('recovery-first'))).run.runId
    advance(120_000)
    await runs.expireQueuedRuns(sessionId)
    const fresh = runs.recoveryPreview(sessionId, runId)!
    const next = (await runs.resume(request('recovery-fresh', fresh.previewVersion))).run.runId
    await complete(engine, next)
    advance(89.5 * day)
    await runs.prune()
    expect(engine.repository.getRun(runId)).toBeUndefined()
    expect(engine.repository.getRun(expired)?.status).toBe('interrupted')
    expect(runs.attentionPage(sessionId, 10).total).toBe(0)
    expect(runs.recoveryPreview(sessionId, expired)?.canResume).toBe(false)
    await expect(runs.resume({ sessionId, runId: expired })).rejects.toMatchObject({ code: 'TASK_REVISION_CONFLICT' })
    await engine.dispose()
  })

  it('continues from a blocked Agent successor, never from its already consumed parent', async () => {
    const { engine, runId, request } = await setup()
    const runs = engine.runService
    const { run } = await runs.resume({ sessionId, runId })
    await runs.finish({ sessionId, runId: run.runId, executionToken: run.executionToken, status: 'blocked', summary: '需要新输入' })
    expect(runs.attentionPage(sessionId, 10).items).toMatchObject([{ runId: run.runId }])
    await expect(runs.resume(request('recovery-stale'))).rejects.toMatchObject({ code: 'TASK_REVISION_CONFLICT', relatedRunId: run.runId })
    await expect(runs.resume({ sessionId, runId: run.runId })).resolves.toMatchObject({ run: { resumesRunId: run.runId } })
    await engine.dispose()
  })
})
