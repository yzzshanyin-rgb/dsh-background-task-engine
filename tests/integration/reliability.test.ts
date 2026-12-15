/**
 * V1.2.0 reliability tests: the acceptance matrix in PRD §8 that cannot be
 * expressed through a single tool call — concurrency, idempotency races,
 * execution credentials, schedule journal reconciliation, migration of old
 * data and stable cursors.
 */

import { describe, expect, it, vi } from 'vitest'

import { createHarness, SESSION_A, SESSION_B, expectOk, errorCode, THREE_STEPS, type Harness } from '../helpers/harness.js'
import { FakeDomain, FakeDomainFacility, FakeSchedule } from '../helpers/fakes.js'
import { TaskEngine } from '../../src/services/engine.js'
import { engineOf } from '../../src/index.js'
import { configRefs, type EngineConfigValues } from '../../src/config.js'
import { createDomainSpec, META_KEY, runMigrations, verifyIntegrity } from '../../src/storage/spec.js'
import { MIGRATIONS } from '../../src/storage/spec.js'
import {
  MAX_RETIRED_SCHEDULE_IDS,
  SCHEMA_VERSION,
  TABLES,
  appendRetiredScheduleId,
  idempotencyKeyOf,
  type IdempotencyRecord,
  type RunRecord,
} from '../../src/domain/records.js'

/** An engine wired to a durable fake domain, for tests that need internals. */
function buildEngine(config: Partial<EngineConfigValues> = {}, stored?: FakeDomain, schedule = new FakeSchedule(), liveness?: ConstructorParameters<typeof TaskEngine>[4]): { engine: TaskEngine; domain: FakeDomain } {
  const facility = new FakeDomainFacility()
  facility.domain = stored
  const engine = new TaskEngine(
    {
      storageDomain: facility,
      schedule,
      emit: () => undefined,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      inject: () => undefined,
      effect: () => undefined,
    },
    configRefs(config),
    () => new Date().toISOString(),
    undefined,
    liveness,
  )
  return { engine, domain: facility.domain! }
}

function threeSteps(): Array<{ title: string; instruction: string; completionCriteria: string }> {
  return THREE_STEPS.map((step) => ({ ...step }))
}

describe('idempotency under concurrency (PRD §2.1)', () => {
  it('turns 20 concurrent triggers on one key into a single run', async () => {
    const { engine } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({
      sessionId: SESSION_A,
      title: '并发巡检',
      steps: threeSteps(),
    })

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId, manualRunId: 'burst-1' }),
      ),
    )

    const runIds = new Set(results.map((result) => result.run.runId))
    expect(runIds.size).toBe(1)
    expect(engine.repository.listRuns()).toHaveLength(1)
    // Only the winner did work; the other 19 are marked deduplicated.
    expect(results.filter((result) => result.deduplicated).length).toBe(19)
  })

  it('gives a different key a different run, but still respects the per-task cap', async () => {
    const { engine } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '并发巡检', steps: threeSteps() })
    await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId, manualRunId: 'one' })

    await expect(
      engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId, manualRunId: 'two' }),
    ).rejects.toMatchObject({ code: 'TASK_ALREADY_RUNNING' })
  })

  it('releases the reservation when creation fails, so a retry can succeed', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '并发巡检', steps: threeSteps() })

    // Break the run table for one attempt: the run cannot be written, but the
    // idempotency reservation was already taken.
    const runs = domain.table(TABLES.runs)
    const original = runs.put.bind(runs)
    ;(runs as unknown as { put: typeof runs.put }).put = async () => {
      throw new Error('磁盘写入失败')
    }
    await expect(
      engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId, manualRunId: 'retry-1' }),
    ).rejects.toBeTruthy()
    ;(runs as unknown as { put: typeof original }).put = original

    const retried = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId, manualRunId: 'retry-1' })
    expect(retried.deduplicated).toBe(false)
    expect(retried.run.status).toBe('running')
  })
})

describe('concurrency caps (PRD §2.2)', () => {
  it('enforces the session-wide cap and frees the slot when a run finishes', async () => {
    const { engine } = buildEngine({ maxActiveRunsPerOwner: 1 })
    await engine.ready
    const first = await engine.taskService.create({ sessionId: SESSION_A, title: '任务一', steps: threeSteps() })
    const second = await engine.taskService.create({ sessionId: SESSION_A, title: '任务二', steps: threeSteps() })

    const run = await engine.runService.start({ sessionId: SESSION_A, taskId: first.taskId })
    await expect(engine.runService.start({ sessionId: SESSION_A, taskId: second.taskId })).rejects.toMatchObject({
      code: 'TASK_MAX_CONCURRENCY',
    })

    for (const step of run.steps) {
      await engine.runService.reportStep({
        sessionId: SESSION_A, runId: run.run.runId, executionToken: engine.repository.getRun(run.run.runId)?.executionToken, stepId: step.stepId, action: 'started',
      })
      await engine.runService.reportStep({
        sessionId: SESSION_A, runId: run.run.runId, executionToken: engine.repository.getRun(run.run.runId)?.executionToken, stepId: step.stepId, action: 'completed', summary: '完成',
      })
    }
    await engine.runService.finish({ sessionId: SESSION_A, runId: run.run.runId, executionToken: engine.repository.getRun(run.run.runId)?.executionToken, status: 'succeeded', summary: '完成' })

    // The finished run released its slot.
    await expect(engine.runService.start({ sessionId: SESSION_A, taskId: second.taskId })).resolves.toBeTruthy()
  })

  it('counts runs per owner, not globally', async () => {
    const { engine } = buildEngine({ maxActiveRunsPerOwner: 1 })
    await engine.ready
    const mine = await engine.taskService.create({ sessionId: SESSION_A, title: '我的任务', steps: threeSteps() })
    const other = await engine.taskService.create({ sessionId: SESSION_B, title: '别人的任务', steps: threeSteps() })

    await engine.runService.start({ sessionId: SESSION_A, taskId: mine.taskId })
    // SESSION_B has its own budget, but cannot start SESSION_A's task.
    await expect(engine.runService.start({ sessionId: SESSION_B, taskId: other.taskId })).resolves.toBeTruthy()
    await expect(engine.runService.start({ sessionId: SESSION_B, taskId: mine.taskId })).rejects.toMatchObject({
      code: 'TASK_NOT_FOUND',
    })
  })
})

describe('execution credentials (PRD §3.2)', () => {
  it('accepts a heartbeat from the holder and rejects a foreign token', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '心跳', steps: threeSteps() })
    const started = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId })
    const token = domain.table<Record<string, unknown>>(TABLES.runs).get(started.run.runId)!.executionToken as string
    expect(token).toMatch(/^exec_/)

    await new Promise((resolve) => setTimeout(resolve, 5))
    const beat = await engine.runService.heartbeat({
      sessionId: SESSION_A, runId: started.run.runId, executionToken: token, note: '仍在执行',
    })
    expect(beat.accepted).toBe(true)
    expect(beat.run.lastHeartbeatAt).not.toBe(started.run.lastHeartbeatAt)
    expect(Date.parse(beat.leaseExpiresAt)).toBeGreaterThan(Date.now())

    await expect(
      engine.runService.heartbeat({ sessionId: SESSION_A, runId: started.run.runId, executionToken: 'exec_forged' }),
    ).rejects.toMatchObject({ code: 'TASK_RUN_INTERRUPTED' })
  })

  it('refuses reports from the previous generation after a resume', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '代际', steps: threeSteps() })
    const started = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId })
    const oldToken = domain.table<Record<string, unknown>>(TABLES.runs).get(started.run.runId)!.executionToken as string

    await engine.runService.reportStep({
      sessionId: SESSION_A, runId: started.run.runId, executionToken: engine.repository.getRun(started.run.runId)?.executionToken, stepId: started.steps[0]!.stepId, action: 'failed',
      error: { code: 'BOOM', message: '工具失败' },
    })
    await engine.runService.finish({ sessionId: SESSION_A, runId: started.run.runId, executionToken: engine.repository.getRun(started.run.runId)?.executionToken, status: 'failed', summary: '失败' })

    const resumed = await engine.runService.resume({
      sessionId: SESSION_A, runId: started.run.runId, confirmation: '已确认旧执行终止',
    })
    const newToken = domain.table<Record<string, unknown>>(TABLES.runs).get(resumed.run.runId)!.executionToken as string
    expect(newToken).not.toBe(oldToken)
    expect(resumed.run.resumesRunId).toBe(started.run.runId)
    expect(resumed.run.executionGeneration).toBe(2)

    await expect(
      engine.runService.reportStep({
        sessionId: SESSION_A, runId: resumed.run.runId, stepId: resumed.steps[0]!.stepId,
        action: 'started', executionToken: oldToken,
      }),
    ).rejects.toMatchObject({ code: 'TASK_RUN_INTERRUPTED' })
  })

  it('marks a silent run as suspected before interrupting it', async () => {
    const { engine, domain } = buildEngine({ staleRunAfterMinutes: 1 })
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '失联', steps: threeSteps() })
    const started = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId })

    const staleAt = new Date(Date.now() - 10 * 60_000).toISOString()
    const runs = domain.table<Record<string, unknown>>(TABLES.runs)
    runs.seed(started.run.runId, { ...runs.get(started.run.runId)!, lastHeartbeatAt: staleAt, leaseExpiresAt: staleAt })

    // A periodic scan only flags it; nothing is replayed or cancelled on a guess.
    const flagged = await engine.runService.scanStale({ startup: false })
    expect(flagged.suspected).toBe(1)
    expect(engine.repository.getRun(started.run.runId)!.status).toBe('running')
    expect(engine.repository.getRun(started.run.runId)!.staleDetectedAt).toBeTruthy()

    const interrupted = await engine.runService.scanStale({ startup: true })
    expect(interrupted.interrupted).toBe(0)
    const row = engine.repository.getRun(started.run.runId)!
    expect(row.status).toBe('running')
    expect(row.executionToken).toBe(started.run.executionToken)
    expect(row.staleDetectedAt).toBeTruthy()
    // Restart and an expired lease do not prove executor termination.
    expect(engine.repository.listRuns()).toHaveLength(1)
  })
})

describe('TOP2 executor verification', () => {
  it('records distinct instances and interrupts only exact, confirmed old executors at startup', async () => {
    let terminated = false
    const liveness = {
      identify: ({ taskId }: { taskId: string }) => taskId,
      observe: (identity: string) => terminated && identity === dead.taskId ? 'terminated' as const : 'alive' as const,
    }
    const { engine, domain } = buildEngine({}, undefined, undefined, liveness)
    await engine.ready
    const dead = await engine.taskService.create({ sessionId: SESSION_A, title: '宿主已确认退出', steps: threeSteps() })
    const alive = await engine.taskService.create({ sessionId: SESSION_A, title: '热重载仍在执行', steps: threeSteps() })
    const gone = (await engine.runService.start({ sessionId: SESSION_A, taskId: dead.taskId })).run
    const active = (await engine.runService.start({ sessionId: SESSION_A, taskId: alive.taskId })).run
    expect(gone).toMatchObject({ engineInstanceId: engine.instanceId, executorIdentity: dead.taskId })
    await engine.dispose()
    terminated = true
    const reopened = buildEngine({}, domain, undefined, liveness).engine
    await reopened.ready
    expect(reopened.instanceId).not.toBe(engine.instanceId)
    expect(reopened.repository.getRun(gone.runId)).toMatchObject({ status: 'interrupted',
      interruptionReason: 'executor_terminated', livenessEvidence: 'host_confirmed', executionGeneration: 2 })
    expect(reopened.repository.getRun(active.runId)).toMatchObject({ status: 'running', executionToken: active.executionToken })
    expect(reopened.repository.listActiveRuns()).toEqual([expect.objectContaining({ runId: active.runId })])
    expect((await reopened.runService.scanStale({ startup: true })).interrupted).toBe(0)
    await reopened.dispose()
  })

  it('rejects a stale confirmation and repairs interruption after a partial write without minting another run', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '人工核验与故障恢复', steps: threeSteps() })
    const { run, steps } = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId })
    const input = { sessionId: SESSION_A, runId: run.runId, executionToken: run.executionToken }
    await engine.runService.reportStep({ ...input, stepId: steps[0]!.stepId, action: 'started' })
    await engine.runService.reportStep({ ...input, stepId: steps[0]!.stepId, action: 'completed', summary: '已完成' })
    await engine.runService.reportStep({ ...input, stepId: steps[1]!.stepId, action: 'started' })
    const makeStale = async () => {
      await engine.repository.mutateRun(run.runId, row => ({
        ...row, lastHeartbeatAt: '2000-01-01T00:00:00.000Z', leaseExpiresAt: '2000-01-01T00:00:00.000Z',
      }))
      return engine.runService.livenessPreview(engine.repository.getRun(run.runId)!)!
    }
    const preview = await makeStale()
    const verify = (data: typeof preview, decision = 'executor_stopped' as const) =>
      engine.runService.verifyLiveness({ ...data, sessionId: SESSION_A, taskId: task.taskId, runId: run.runId,
        decision, requestId: 'test_termination', confirmed: true })
    await engine.runService.heartbeat(input)
    await expect(verify(preview)).rejects.toMatchObject({ code: 'TASK_LIVENESS_CHANGED' })
    expect(engine.repository.getRun(run.runId)?.status).toBe('running')
    const latest = await makeStale()
    vi.spyOn(engine.repository, 'mutateStep').mockRejectedValueOnce(new Error('step write unavailable'))
    await expect(verify(latest)).rejects.toBeTruthy()
    expect(engine.repository.getRun(run.runId)).toMatchObject({ status: 'interrupted', interruptionRepairPending: true })
    expect(engine.repository.getRun(run.runId)?.executionToken).toBeUndefined()
    await expect(engine.runService.heartbeat(input)).rejects.toMatchObject({ code: 'TASK_RUN_ALREADY_FINISHED' })
    await engine.dispose()
    const reopened = buildEngine({}, domain).engine
    await reopened.ready
    expect(await reopened.runService.stepsOf(run.runId)).toEqual([
      expect.objectContaining({ status: 'completed', summary: '已完成' }),
      expect.objectContaining({ status: 'failed', failureCategory: 'external_side_effect' }),
      expect.objectContaining({ status: 'pending' }),
    ])
    expect(reopened.repository.getRun(run.runId)?.interruptionRepairPending).toBeUndefined()
    expect(reopened.repository.listActiveRuns()).toHaveLength(0)
    expect(reopened.repository.listRuns()).toHaveLength(1)
    expect(reopened.runService.recoveryPreview(SESSION_A, run.runId)).toMatchObject({ needsConfirmation: true })
    await reopened.dispose()
  })
})

describe('1.2.13 audit regressions', () => {
  it('will not report success or full progress when a required snapshot step row is missing', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '缺失步骤', steps: threeSteps() })
    const { run, steps } = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId })
    const context = { runId: run.runId, sessionId: SESSION_A, executionToken: run.executionToken }
    for (const step of steps.slice(0, -1)) {
      await engine.runService.reportStep({ ...context, stepId: step.stepId, action: 'started' })
      await engine.runService.reportStep({ ...context, stepId: step.stepId, action: 'completed' })
    }
    await domain.table(TABLES.steps).delete(run.runId + '/' + steps.at(-1)!.stepId)
    expect((await engine.runService.reconcileRun(run.runId)).run).toMatchObject({ status: 'running', progress: 66, requiredTotal: 3 })
    await expect(engine.runService.finish({ ...context, status: 'succeeded' })).rejects
      .toMatchObject({ code: 'TASK_STEP_ORDER_INVALID', message: expect.stringContaining('缺少') })
    expect(engine.repository.getRun(run.runId)?.status).toBe('running')
    await engine.dispose()
  })

  it('clears stale health on confirmed activity without forging a heartbeat or changing authority', async () => {
    const { engine } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '仍在执行', steps: threeSteps() })
    const { run } = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId })
    const epoch = '2000-01-01T00:00:00.000Z'
    const stale = await engine.repository.mutateRun(run.runId, row => ({
      ...row, lastHeartbeatAt: epoch, leaseExpiresAt: epoch, staleDetectedAt: epoch,
    }))
    const preview = engine.runService.livenessPreview(stale)!
    await engine.runService.verifyLiveness({ ...preview, sessionId: SESSION_A, taskId: task.taskId, runId: run.runId,
      decision: 'executor_running', requestId: 'audit_review_running', confirmed: false })
    const fresh = engine.repository.getRun(run.runId)!
    expect(fresh).toMatchObject({ status: 'running', lastHeartbeatAt: epoch, executionToken: run.executionToken })
    expect(engine.runService.healthOf(fresh).health).toBe('normal')
    expect(engine.runService.attentionPage(SESSION_A, 20).total).toBe(0)
    await engine.dispose()
  })

  it('advances a bounded live scan to rows beyond the first page', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '扫描历史占位', steps: threeSteps() })
    const { run } = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId })
    const old = '2000-01-01T00:00:00.000Z'
    for (let index = 0; index < 55; index++) {
      const entry = { ...run, runId: 'run_scan_' + String(index).padStart(2, '0'), lastHeartbeatAt: old, leaseExpiresAt: old }
      domain.table<RunRecord>(TABLES.runs).seed(entry.runId, entry)
      await engine.repository.addActiveRun(entry)
    }
    const one = await engine.runService.scanStale({ startup: false, sessionId: SESSION_A })
    const two = await engine.runService.scanStale({ startup: false, sessionId: SESSION_A })
    expect(one.scanned).toBe(50)
    expect(one.suspected + two.suspected).toBe(55)
    expect(engine.repository.getRun('run_scan_54')?.staleDetectedAt).toBeTruthy()
    await engine.dispose()
  })
})

describe('run summary repair (PRD §2.3)', () => {
  it('recomputes a cached progress that drifted from the steps', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '漂移', steps: threeSteps() })
    const started = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId })
    await engine.runService.reportStep({
      sessionId: SESSION_A, runId: started.run.runId, executionToken: engine.repository.getRun(started.run.runId)?.executionToken, stepId: started.steps[0]!.stepId, action: 'started',
    })
    await engine.runService.reportStep({
      sessionId: SESSION_A, runId: started.run.runId, executionToken: engine.repository.getRun(started.run.runId)?.executionToken, stepId: started.steps[0]!.stepId, action: 'completed', summary: '完成',
    })

    // Simulate the crash window: the step write landed, the run summary did not.
    const runs = domain.table<Record<string, unknown>>(TABLES.runs)
    runs.seed(started.run.runId, { ...runs.get(started.run.runId)!, progress: 0, requiredCompleted: 0 })
    const report = verifyIntegrity(domain as never)
    expect(report.issues.map((issue) => issue.kind)).toContain('progress-drift')

    const repaired = await engine.runService.reconcileRun(started.run.runId)
    expect(repaired.repaired).toBe(true)
    expect(repaired.run.progress).toBe(33)
    expect(repaired.run.requiredCompleted).toBe(1)
    expect(verifyIntegrity(domain as never).issues.map((issue) => issue.kind)).not.toContain('progress-drift')
  })
})

describe('schedule journal (PRD §4)', () => {
  it('reconciles a host rule when the task write failed after creation', async () => {
    const { engine } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '定时巡检', steps: threeSteps() })
    vi.spyOn(engine.repository, 'mutateTask').mockRejectedValueOnce(new Error('本地写入失败'))

    const input = { sessionId: SESSION_A, taskId: task.taskId, timing: { kind: 'every' as const, everySeconds: 3600 } }
    await expect(engine.taskService.scheduleCreate(input)).rejects.toThrow('本地写入失败')
    await expect(engine.taskService.scheduleCreate(input)).rejects.toMatchObject({ code: 'TASK_SCHEDULE_FAILED' })
    expect(engine.taskService.scheduleOperations(SESSION_A, task.taskId)[0]?.status).toBe('reconciling')
    expect(engine.repository.getTask(task.taskId)?.scheduleRef).toBeUndefined()

    await expect(engine.taskService.reconcileSchedules()).resolves.toMatchObject({ checked: 1, settled: 1 })
    expect(engine.repository.getTask(task.taskId)?.scheduleRef).toMatchObject({ timingKind: 'every' })
  })

  it('keeps a delete pending until the host removes the rule and the local reference is cleared', async () => {
    const { engine } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '定时巡检', steps: threeSteps() })
    const input = { sessionId: SESSION_A, taskId: task.taskId }
    await engine.taskService.scheduleCreate({ ...input, timing: { kind: 'every', everySeconds: 3600 } })
    vi.spyOn(engine.scheduleAdapter, 'remove').mockRejectedValueOnce(new Error('宿主暂时不可用'))

    await expect(engine.taskService.scheduleDelete(input)).rejects.toThrow('宿主暂时不可用')
    await expect(engine.taskService.reconcileSchedules()).resolves.toMatchObject({ settled: 0, ambiguous: 1 })
    const ref = engine.repository.requireTask(task.taskId).scheduleRef!
    expect(ref).toBeDefined()
    await engine.scheduleAdapter.remove(ref.scheduleId, input.sessionId)
    await expect(engine.taskService.reconcileSchedules()).resolves.toMatchObject({ settled: 1, ambiguous: 0 })
    expect(engine.repository.getTask(task.taskId)?.scheduleRef).toBeUndefined()
  })

  it('creates just one host rule when requests overlap', async () => {
    const { engine } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '定时巡检', steps: threeSteps() })
    const create = vi.spyOn(engine.scheduleAdapter, 'create')
    const input = { sessionId: SESSION_A, taskId: task.taskId, timing: { kind: 'every' as const, everySeconds: 3600 } }
    const results = await Promise.allSettled([engine.taskService.scheduleCreate(input), engine.taskService.scheduleCreate(input)])
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
    expect(create).toHaveBeenCalledTimes(1)
  })
})

describe('migration of v1 data (PRD §7)', () => {
  it('adds liveness defaults without touching status and rebuilds indexes', async () => {
    const facility = new FakeDomainFacility()
    const domain = await facility.open(createDomainSpec() as never)
    const old = '2026-11-20T00:00:00.000Z'

    // A v1-shaped task and run: no executionGeneration, no heartbeat, no index.
    await domain.table(TABLES.tasks).put('tsk_old00000000000000001', {
      taskId: 'tsk_old00000000000000001',
      title: '旧任务',
      status: 'active',
      revision: 1,
      ownerSessionId: SESSION_A,
      steps: [{ stepId: 'stp_1', title: '一步', instruction: '做', order: 1, required: true }],
      createdAt: old,
      updatedAt: old,
      schemaVersion: 1,
    } as never)
    await domain.table(TABLES.runs).put('run_old00000000000000001', {
      runId: 'run_old00000000000000001',
      taskId: 'tsk_old00000000000000001',
      taskRevision: 1,
      taskOwnerSessionId: SESSION_A,
      sessionId: SESSION_A,
      status: 'failed',
      triggerType: 'manual',
      progress: 0,
      requiredTotal: 1,
      requiredCompleted: 0,
      totalSteps: 1,
      startedAt: old,
      updatedAt: old,
      finishedAt: old,
      error: { code: 'OLD', message: '旧失败' },
      templateSnapshot: {
        revision: 1,
        title: '旧任务',
        steps: [{ stepId: 'stp_1', title: '一步', instruction: '做', order: 1, required: true }],
      },
      schemaVersion: 1,
    } as never)
    await domain.table(TABLES.steps).put('run_old00000000000000001/stp_1', {
      runId: 'run_old00000000000000001',
      stepId: 'stp_1',
      taskId: 'tsk_old00000000000000001',
      order: 1,
      title: '一步',
      required: true,
      status: 'failed',
      attempt: 1,
      finishedAt: old,
      updatedAt: old,
    } as never)
    await domain.table(TABLES.meta).put(META_KEY, { schemaVersion: 1, appliedMigrations: {} } as never)

    await runMigrations(domain as never, MIGRATIONS, () => new Date())

    const run = await domain.table<Record<string, unknown>>(TABLES.runs).get('run_old00000000000000001')!
    expect(run.schemaVersion).toBe(SCHEMA_VERSION)
    expect(run.status).toBe('failed') // never re-labelled as interrupted
    expect(run.executionGeneration).toBe(1)
    expect(run.lastHeartbeatAt).toBe(old)
    expect(run.leaseExpiresAt).toBeUndefined() // no lease invented for old runs
    const step = await domain.table<Record<string, unknown>>(TABLES.steps).get('run_old00000000000000001/stp_1')!
    expect(step.retryPolicy).toBe('verify_before_retry')

    // The rebuilt index makes old runs visible to keyset pagination.
    const index = [...domain.table<Record<string, unknown>>(TABLES.runIndex).entries()]
    expect(index.length).toBe(1)

    // Re-running is a no-op.
    const again = await runMigrations(domain as never, MIGRATIONS, () => new Date())
    expect(again.applied).toEqual([])
  })
})

describe('stable history cursors (PRD §7.1)', () => {
  it('pages runs sharing one timestamp without duplicates or gaps', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '大量历史', steps: threeSteps() })
    const sameInstant = '2026-11-20T00:00:00.000Z'
    const runs = domain.table<Record<string, unknown>>(TABLES.runs)

    for (let index = 0; index < 30; index += 1) {
      const runId = `run_seed${String(index).padStart(16, '0')}`
      runs.seed(runId, {
        runId,
        taskId: task.taskId,
        taskRevision: 1,
        taskOwnerSessionId: SESSION_A,
        sessionId: SESSION_A,
        status: 'succeeded',
        triggerType: 'manual',
        progress: 100,
        requiredTotal: 3,
        requiredCompleted: 3,
        totalSteps: 3,
        startedAt: sameInstant,
        updatedAt: sameInstant,
        finishedAt: sameInstant,
        templateSnapshot: { revision: 1, title: '大量历史', steps: task.steps },
        schemaVersion: SCHEMA_VERSION,
      })
      domain.table(TABLES.runIndex).seed(`${task.taskId}/${sameInstant}/${runId}`, {
        runId,
        taskId: task.taskId,
        ownerSessionId: SESSION_A,
        status: 'succeeded',
        startedAt: sameInstant,
      })
    }

    const seen: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 10; page += 1) {
      const result = await engine.runService.history({ sessionId: SESSION_A, taskId: task.taskId, limit: 7, cursor })
      seen.push(...result.rows.map((row) => row.runId))
      if (result.nextCursor === undefined) break
      cursor = result.nextCursor
    }

    expect(new Set(seen).size).toBe(seen.length)
    expect(seen).toHaveLength(30)
  })
})

describe('pruning never touches live work (PRD §7.2)', () => {
  it('keeps active runs and their steps while removing old terminal ones', async () => {
    const { engine } = buildEngine({ historyRetentionDays: 1 })
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '清理', steps: threeSteps() })
    const live = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId })

    const pruned = await engine.runService.prune()
    expect(pruned.runsDeleted).toBe(0)
    expect(engine.repository.getRun(live.run.runId)).toBeDefined()
    expect(engine.repository.listSteps(live.run.runId)).toHaveLength(3)
  })
})

describe('tool surface still respects isolation', () => {
  it('never exposes another session task through the engine status', async () => {
    const harness: Harness = createHarness()
    const task = expectOk(await harness.call('task_create', SESSION_A, { title: '隔离任务', steps: threeSteps() }))
    const status = expectOk(await harness.call('task_engine_status', SESSION_B, {}))
    expect(status.activeRunCount).toBe(0)
    expect(status.taskCount).toBe(0)
    expect(errorCode(await harness.call('task_get', SESSION_B, { taskId: task.taskId }))).toBe('TASK_NOT_FOUND')
  })
})


describe('run and task consistency', () => {
  it('enforces the owner limit across simultaneous starts for different tasks', async () => {
    const { engine } = buildEngine({ maxActiveRunsPerOwner: 1 })
    await engine.ready
    const tasks = await Promise.all(['任务甲', '任务乙'].map((title) =>
      engine.taskService.create({ sessionId: SESSION_A, title, steps: threeSteps() }),
    ))
    const starts = await Promise.allSettled(tasks.map(({ taskId }) =>
      engine.runService.start({ sessionId: SESSION_A, taskId }),
    ))
    expect(starts[0]?.status).toBe('fulfilled')
    expect(starts[1]).toMatchObject({ status: 'rejected', reason: { code: 'TASK_MAX_CONCURRENCY' } })
    expect(engine.repository.listActiveRuns()).toHaveLength(1)
  })

  it('rolls back a failed history-index write and allows retry with the same key', async () => {
    const { engine } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '索引巡检', steps: threeSteps() })
    const input = { sessionId: SESSION_A, taskId: task.taskId, manualRunId: 'retry' }
    vi.spyOn(engine.repository, 'putRunIndex').mockRejectedValueOnce(new Error('索引写入失败'))
    await expect(engine.runService.start(input)).rejects.toThrow('索引写入失败')
    expect(engine.repository.listRuns()).toHaveLength(0)
    expect(engine.repository.listActiveRuns()).toHaveLength(0)
    expect([...engine.repository.steps.entries()]).toHaveLength(0)
    await expect(engine.runService.start(input)).resolves.toMatchObject({ deduplicated: false })
  })

  it('filters history by the stored run state even when an older index is stale', async () => {
    const { engine } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '历史巡检', steps: threeSteps() })
    const input = { sessionId: SESSION_A, taskId: task.taskId }
    const { run } = await engine.runService.start({ ...input, defer: true })
    await engine.runService.begin({ sessionId: SESSION_A, runId: run.runId })
    expect([...engine.repository.runIndex.entries()][0]?.[1].status).toBe('running')
    await engine.repository.putRunIndex(run)
    expect(engine.runService.history({ ...input, status: 'queued' }).rows).toHaveLength(0)
    expect(engine.runService.history({ ...input, status: 'running' }).rows).toMatchObject([{ runId: run.runId }])
  })

  it('returns the newest five runs and ignores malformed task-list cursors', async () => {
    const { engine } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '历史巡检', steps: threeSteps() })
    for (let index = 0; index < 6; index += 1) {
      const { run } = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId, defer: true })
      await engine.runService.cancelQueued(SESSION_A, run.taskId, run.runId)
    }
    const expected = engine.runService.history({ sessionId: SESSION_A, taskId: task.taskId, limit: 5 }).rows
    expect(engine.taskService.get(SESSION_A, task.taskId).recentRuns.map(({ runId }) => runId)).toEqual(expected.map(({ runId }) => runId))
    const cursor = Buffer.from('{}').toString('base64url')
    expect(engine.taskService.list({ sessionId: SESSION_A, cursor }).items).toMatchObject([{ taskId: task.taskId }])
  })
})

describe('startup recovery of interrupted writes', () => {
  it('reopens the persisted state after each run creation write', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '写入边界', steps: threeSteps() })
    const input = { sessionId: SESSION_A, taskId: task.taskId, manualRunId: 'crash' }
    const snapshots: FakeDomain[] = []
    const writes = vi.spyOn(domain.writes, 'push').mockImplementation((write) => {
      const copy = new FakeDomain(domain.spec)
      for (const name of Object.values(TABLES)) {
        for (const [key, row] of domain.table(name).entries()) copy.table(name).seed(key, structuredClone(row))
      }
      snapshots.push(copy)
      return Array.prototype.push.call(domain.writes, write)
    })
    const { run } = await engine.runService.start(input)
    writes.mockRestore()
    expect(snapshots).toHaveLength(8)

    for (const stored of snapshots) {
      const hadRun = stored.table(TABLES.runs).get(run.runId) !== undefined
      const firstBoot = buildEngine({}, stored).engine
      await firstBoot.ready
      await firstBoot.dispose()
      const secondBoot = buildEngine({}, stored).engine
      await secondBoot.ready
      const retried = await secondBoot.runService.start(input)
      expect(retried.deduplicated).toBe(hadRun)
      if (hadRun) expect(retried.run.runId).toBe(run.runId)
      expect(secondBoot.repository.listRuns()).toHaveLength(1)
      expect(secondBoot.repository.listActiveRuns()).toHaveLength(1)
      expect(secondBoot.repository.steps.size).toBe(3)
      expect(secondBoot.recheckIntegrity()?.issues).toEqual([])
      await secondBoot.dispose()
    }
  })

  it('retries an interrupted repair and preserves terminal state', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '重复修复', steps: threeSteps() })
    const input = { sessionId: SESSION_A, taskId: task.taskId, manualRunId: 'repair', defer: true }
    const { run } = await engine.runService.start(input)
    await engine.runService.cancelQueued(SESSION_A, run.taskId, run.runId)
    const idem = domain.table<IdempotencyRecord>(TABLES.idempotency)
    const key = idempotencyKeyOf(task.taskId, run.idempotencyKey!)
    const { runId: _runId, ...row } = idem.get(key)!
    idem.seed(key, { ...row, state: 'reserved' }) // 1.2.4 reservations omit runId.
    await engine.repository.deleteRunIndex(run)
    await engine.repository.addActiveRun(run)
    await engine.dispose()

    vi.spyOn(idem, 'update').mockRejectedValueOnce(new Error('修复中断'))
    await expect(buildEngine({}, domain).engine.ready).rejects.toMatchObject({ code: 'TASK_STORAGE_ERROR' })
    const restored = buildEngine({}, domain).engine
    await restored.ready
    await expect(restored.runService.start(input)).resolves.toMatchObject({
      deduplicated: true, run: { runId: run.runId, status: 'skipped' },
    })
    expect(restored.repository.listActiveRuns()).toHaveLength(0)
    expect(restored.recheckIntegrity()?.ok).toBe(true)
  })

  it('blocks duplicate records sharing a key and scopes diagnostics to the owner', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '保留冲突', steps: threeSteps() })
    const input = { sessionId: SESSION_A, taskId: task.taskId, manualRunId: 'conflict' }
    const { run } = await engine.runService.start(input)
    domain.table<RunRecord>(TABLES.runs).seed('run_duplicate', { ...run, runId: 'run_duplicate' })
    await engine.dispose()
    const restored = buildEngine({}, domain).engine
    await restored.ready
    await expect(restored.runService.start(input)).rejects.toMatchObject({ code: 'TASK_STORAGE_ERROR' })
    expect(restored.repository.listRuns()).toHaveLength(2)
    expect(restored.recheckIntegrity(SESSION_A)?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'idempotency-drift', severity: 'manual' }),
    ]))
    expect(restored.recheckIntegrity(SESSION_B)?.issues).toEqual([])
  })
})

describe('schedule reconciliation after a local write fails', () => {
  it.each(['update', 'pause', 'resume'] as const)('repairs a confirmed %s without repeating the host operation', async (action) => {
    const schedule = new FakeSchedule()
    const { engine, domain } = buildEngine({}, undefined, schedule)
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '定时对账', steps: threeSteps() })
    const input = { sessionId: SESSION_A, taskId: task.taskId }
    const { scheduleId } = await engine.taskService.scheduleCreate({ ...input, timing: { kind: 'every', everySeconds: 300 } })
    if (action === 'resume') await engine.taskService.scheduleSetActive({ ...input, active: false })
    vi.spyOn(engine.repository, 'mutateTask').mockRejectedValueOnce(new Error('本地写入失败'))
    const request = action === 'update'
      ? engine.taskService.scheduleUpdate({ ...input, timing: { kind: 'every', everySeconds: 600 } })
      : engine.taskService.scheduleSetActive({ ...input, active: action === 'resume' })
    await expect(request).rejects.toThrow('本地写入失败')
    expect(engine.taskService.scheduleOperations(SESSION_A, task.taskId).at(-1)?.status).toBe('reconciling')
    await engine.dispose()
    const calls = schedule.calls.length
    if (action === 'update') {
      // DSH Desktop returns timing fields on the entry, not under timing.
      vi.spyOn(schedule, 'view').mockResolvedValueOnce({
        id: scheduleId, title: '后台任务', prompt: '', status: 'active', kind: 'every', everySeconds: 600,
      })
    }
    const restored = buildEngine({}, domain, schedule).engine
    await restored.ready
    const ref = restored.repository.requireTask(task.taskId).scheduleRef
    expect(ref).toMatchObject(action === 'update'
      ? { scheduleId, timing: { every_seconds: 600 } }
      : { scheduleId, state: action === 'pause' ? 'paused' : 'active' })
    expect(restored.taskService.scheduleOperations(SESSION_A, task.taskId).at(-1)?.status).toBe('succeeded')
    await expect(restored.taskService.reconcileSchedules()).resolves.toMatchObject({ checked: 0 })
    expect(schedule.calls).toHaveLength(calls)
  })

  it('detects a Schedule service mounted after engine startup', async () => {
    const facility = new FakeDomainFacility()
    let schedule: FakeSchedule | undefined
    const engine = new TaskEngine({
      storageDomain: facility,
      get: (name) => name === 'schedule' ? schedule : undefined,
      inject: () => undefined,
    }, configRefs())
    await engine.ready
    expect((await engine.diagnosticsFor(SESSION_A)).scheduleAvailable).toBe(false)
    schedule = new FakeSchedule()
    expect((await engine.diagnosticsFor(SESSION_A)).scheduleAvailable).toBe(true)
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '延迟挂载', steps: threeSteps() })
    await expect(engine.taskService.scheduleCreate({
      sessionId: SESSION_A, taskId: task.taskId, timing: { kind: 'every', everySeconds: 300 },
    })).resolves.toHaveProperty('scheduleId')
    await engine.dispose()
  })

  it('does not replay a failed delete after a newer update to that rule', async () => {
    const schedule = new FakeSchedule()
    const { engine } = buildEngine({}, undefined, schedule)
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '更新优先', steps: threeSteps() })
    const input = { sessionId: SESSION_A, taskId: task.taskId }
    const { scheduleId } = await engine.taskService.scheduleCreate({ ...input, timing: { kind: 'every', everySeconds: 300 } })
    vi.spyOn(engine.scheduleAdapter, 'remove').mockRejectedValueOnce(new Error('宿主暂时不可用'))
    await expect(engine.taskService.scheduleDelete(input)).rejects.toThrow('宿主暂时不可用')
    await engine.taskService.scheduleUpdate({ ...input, timing: { kind: 'every', everySeconds: 600 } })
    await expect(engine.taskService.reconcileSchedules()).resolves.toMatchObject({ settled: 0, ambiguous: 1 })
    expect(schedule.entries.get(scheduleId)?.timing).toMatchObject({ every_seconds: 600 })
    expect(engine.repository.requireTask(task.taskId).scheduleRef?.scheduleId).toBe(scheduleId)
  })
})

describe('schedule journal convergence', () => {
  it('settles a create the host refused instead of parking it in reconciling', async () => {
    const { engine } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '被拒绝的创建', steps: threeSteps() })
    vi.spyOn(engine.scheduleAdapter, 'create').mockRejectedValueOnce(new Error('宿主拒绝了该规则'))
    await expect(engine.taskService.scheduleCreate({
      sessionId: SESSION_A, taskId: task.taskId, timing: { kind: 'every', everySeconds: 300 },
    })).rejects.toThrow('宿主拒绝了该规则')
    expect(engine.repository.listUnsettledScheduleOps()).toHaveLength(1)

    await expect(engine.taskService.reconcileSchedules()).resolves.toMatchObject({ checked: 1, failed: 1, ambiguous: 0 })
    const [op] = engine.taskService.scheduleOperations(SESSION_A, task.taskId)
    expect(op).toMatchObject({ action: 'create', status: 'failed' })
    expect(op?.reconciledAt).toBeDefined()
    expect(engine.repository.listUnsettledScheduleOps()).toHaveLength(0)
    // Settled rows are not re-examined on the next boot.
    await expect(engine.taskService.reconcileSchedules()).resolves.toMatchObject({ checked: 0 })
    await engine.dispose()
  })

  it('keeps a create reconciling while a loosely matching rule exists', async () => {
    const { engine } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '模糊命中', steps: threeSteps() })
    vi.spyOn(engine.scheduleAdapter, 'create').mockRejectedValueOnce(new Error('宿主中断'))
    await expect(engine.taskService.scheduleCreate({
      sessionId: SESSION_A, taskId: task.taskId, timing: { kind: 'every', everySeconds: 300 },
    })).rejects.toThrow('宿主中断')
    vi.spyOn(engine.scheduleAdapter, 'findByTaskId').mockResolvedValueOnce([])
    vi.spyOn(engine.scheduleAdapter, 'hasTaskHint').mockResolvedValueOnce(true)

    await expect(engine.taskService.reconcileSchedules()).resolves.toMatchObject({ checked: 1, ambiguous: 1, failed: 0 })
    expect(engine.taskService.scheduleOperations(SESSION_A, task.taskId)[0]?.status).toBe('reconciling')
    expect(engine.repository.listUnsettledScheduleOps()).toHaveLength(1)
    await engine.dispose()
  })

  it('fails a request the adapter rejected before the host was called', async () => {
    const schedule = new FakeSchedule()
    const { engine } = buildEngine({}, undefined, schedule)
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '参数不合法', steps: threeSteps() })
    const input = { sessionId: SESSION_A, taskId: task.taskId }
    await engine.taskService.scheduleCreate({ ...input, timing: { kind: 'every', everySeconds: 300 } })
    const hostCalls = schedule.calls.length

    await expect(engine.taskService.scheduleUpdate({
      ...input, timing: { kind: 'at', at: '2020-01-01T00:00:00+08:00' },
    })).rejects.toMatchObject({ code: 'TASK_INVALID_ARGUMENTS' })

    expect(schedule.calls).toHaveLength(hostCalls)
    const op = engine.taskService.scheduleOperations(SESSION_A, task.taskId).at(-1)
    expect(op).toMatchObject({ action: 'update', status: 'failed' })
    expect(engine.repository.listUnsettledScheduleOps()).toHaveLength(0)
    expect(engine.repository.requireTask(task.taskId).scheduleRef?.timing).toMatchObject({ every_seconds: 300 })
    await engine.dispose()
  })
})

describe('board recovery receipts across restart', () => {
  it('returns the persisted queued recovery for the same confirmed request', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '恢复记录', steps: threeSteps() })
    const { run } = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId })
    await engine.runService.finish({ sessionId: SESSION_A, runId: run.runId, executionToken: engine.repository.getRun(run.runId)?.executionToken, status: 'blocked', summary: '等待输入' })
    const preview = engine.runService.recoveryPreview(SESSION_A, run.runId)!
    const request = {
      sessionId: SESSION_A, runId: run.runId,
      board: { taskId: task.taskId, previewVersion: preview.previewVersion, requestId: 'board-restart-001' },
    }
    const queued = await engine.runService.resume(request)
    await engine.dispose()
    const reopened = buildEngine({}, domain).engine
    await reopened.ready
    await expect(reopened.runService.resume(request)).resolves.toMatchObject({
      deduplicated: true, run: { runId: queued.run.runId, status: 'queued', resumesRunId: run.runId },
    })
    expect(reopened.repository.listRuns()).toHaveLength(2)
    await reopened.dispose()
  })
})


describe('queued run lifecycle', () => {
  it('allows normal work alongside a full queue and expires unclaimed runs during live use', async () => {
    const { engine } = buildEngine({ maxActiveRunsPerOwner: 3, staleRunAfterMinutes: 1 })
    await engine.ready
    const create = (title: string) => engine.taskService.create({ sessionId: SESSION_A, title, steps: threeSteps() })
    const queue = []
    for (let i = 0; i < 3; i++) {
      const task = await create('排队 ' + i)
      queue.push((await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId, defer: true })).run)
    }
    const separate = await create('直接运行')
    const running = await engine.runService.start({ sessionId: SESSION_A, taskId: separate.taskId })
    expect(running.run.status).toBe('running')
    for (const run of queue) {
      await engine.repository.mutateRun(run.runId, current => ({ ...current, leaseExpiresAt: '2026-01-01T00:00:00.000Z' }))
    }
    expect(await engine.runService.expireQueuedRuns(SESSION_A)).toBe(3)
    for (const run of queue) {
      expect(engine.repository.getRun(run.runId)).toMatchObject({ status: 'interrupted', needsUserConfirmation: false })
      await expect(engine.runService.begin({ sessionId: SESSION_A, runId: run.runId })).rejects
        .toMatchObject({ code: 'TASK_RUN_ALREADY_FINISHED' })
    }
    expect(engine.repository.listActiveRunsByOwner(SESSION_A).map(row => row.runId)).toEqual([running.run.runId])
    await engine.dispose()
  })

  it('serializes competing claims against the owner execution cap', async () => {
    const { engine } = buildEngine({ maxActiveRunsPerOwner: 2 })
    await engine.ready
    const runs = []
    for (let i = 0; i < 3; i++) {
      const task = await engine.taskService.create({ sessionId: SESSION_A, title: '占位 ' + i, steps: threeSteps() })
      runs.push((await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId, defer: i !== 0 })).run)
    }
    const claims = await Promise.allSettled(runs.slice(1).map(run => engine.runService.begin({ sessionId: SESSION_A, runId: run.runId })))
    expect(claims.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(claims.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'TASK_MAX_CONCURRENCY' } })
    await engine.dispose()
  })
})

describe('bounded schedule verification', () => {
  it('lets the task owner reconcile a stopped create after a template edit without repeating host writes', async () => {
    const harness = createHarness()
    try {
      const task = expectOk(await harness.call('task_create', SESSION_A, { title: '人工对账任务', steps: threeSteps() }))
      const engine = engineOf(harness.ctx)!
      const schedule = harness.schedule!
      vi.spyOn(engine.repository, 'mutateTask').mockRejectedValueOnce(new Error('本地写入失败'))
      const input = { taskId: task.taskId, action: 'create', timing: { kind: 'every', everySeconds: 300 } }
      await harness.call('task_schedule', SESSION_A, input)
      const [hostRule] = schedule.entries.values()
      expect(hostRule).toBeDefined()
      const expectedTiming = hostRule!.timing
      hostRule!.timing = { kind: 'every', every_seconds: 600 }
      for (let count = 0; count < 5; count++) await engine.taskService.reconcileSchedules()
      expect(await engine.diagnosticsFor(SESSION_A)).toMatchObject({ needsUserScheduleOps: 1, unsettledScheduleOps: 0 })
      expect(await engine.diagnosticsFor(SESSION_B)).toMatchObject({ needsUserScheduleOps: 0 })
      expectOk(await harness.call('task_update', SESSION_A, {
        taskId: task.taskId, expectedRevision: 1, title: '修订后的模板', description: '保留本地编辑',
      }))
      const status = expectOk(await harness.call('task_schedule', SESSION_A, { taskId: task.taskId, action: 'status' }))
      expect(status.pendingOperations).toMatchObject([{ status: 'failed_needs_user', action: 'create' }])
      const [op] = status.pendingOperations as Array<{ operationId: string }>
      const retry = { taskId: task.taskId, action: 'reconcile', operationId: op!.operationId, expectedRevision: status.revision, confirmed: true }

      expect(errorCode(await harness.call('task_schedule', SESSION_A, input))).toBe('TASK_SCHEDULE_FAILED')
      expect(errorCode(await harness.call('task_schedule', SESSION_B, retry))).toBe('TASK_NOT_FOUND')
      expect(errorCode(await harness.call('task_schedule', SESSION_A, { ...retry, confirmed: false }))).toBe('TASK_INVALID_ARGUMENTS')
      expect(errorCode(await harness.call('task_schedule', SESSION_A, { ...retry, expectedRevision: 99 }))).toBe('TASK_REVISION_CONFLICT')
      expect(errorCode(await harness.call('task_schedule', SESSION_A, retry))).toBe('TASK_SCHEDULE_FAILED')
      expect(engine.repository.getScheduleOp(op!.operationId)?.status).toBe('failed_needs_user')

      hostRule!.timing = expectedTiming
      const results = await Promise.all([harness.call('task_schedule', SESSION_A, retry), harness.call('task_schedule', SESSION_A, retry)])
      for (const result of results) expect(result).toMatchObject({ operationStatus: 'succeeded', revision: 3 })
      expect(engine.repository.requireTask(String(task.taskId))).toMatchObject({
        title: '修订后的模板', description: '保留本地编辑', scheduleRef: { scheduleId: hostRule!.id },
      })
      expect(await engine.diagnosticsFor(SESSION_A)).toMatchObject({ needsUserScheduleOps: 0 })
      expect(schedule.calls.filter(call => call.op === 'create' || call.op === 'edit').map(call => call.op)).toEqual(['create'])
    } finally {
      await harness.dispose()
    }
  })

  it('allows a new create after the host confirms a stopped operation has no matching rule', async () => {
    const schedule = new FakeSchedule()
    const { engine } = buildEngine({}, undefined, schedule)
    try {
      await engine.ready
      const task = await engine.taskService.create({ sessionId: SESSION_A, title: '定时重建', steps: threeSteps() })
      const input = { sessionId: SESSION_A, taskId: task.taskId, timing: { kind: 'every' as const, everySeconds: 300 } }
      vi.spyOn(engine.repository, 'mutateTask').mockRejectedValueOnce(new Error('本地写入失败'))
      await expect(engine.taskService.scheduleCreate(input)).rejects.toThrow('本地写入失败')
      const [hostRule] = schedule.entries.values()
      hostRule!.prompt = '需要人工核对的任务 ' + task.taskId
      for (let count = 0; count < 5; count++) await engine.taskService.reconcileSchedules()
      await expect(engine.taskService.scheduleCreate(input)).rejects.toMatchObject({ code: 'TASK_SCHEDULE_FAILED' })
      const [op] = engine.taskService.scheduleOperations(SESSION_A, task.taskId)
      expect(op?.status).toBe('failed_needs_user')
      schedule.entries.delete(hostRule!.id)
      await expect(engine.taskService.retryScheduleOperation({
        ...input, operationId: op!.operationId, expectedRevision: 1, confirmed: true,
      })).resolves.toMatchObject({ op: { status: 'failed' } })
      await expect(engine.taskService.scheduleCreate(input)).resolves.toHaveProperty('scheduleId')
      expect(schedule.entries.size).toBe(1)
    } finally {
      await engine.dispose()
    }
  })

  it('settles a reformatted update and stops retrying a genuinely different rule', async () => {
    const schedule = new FakeSchedule()
    const { engine } = buildEngine({}, undefined, schedule)
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '核对规则', steps: threeSteps() })
    const input = { sessionId: SESSION_A, taskId: task.taskId }
    const { scheduleId } = await engine.taskService.scheduleCreate({ ...input, timing: { kind: 'every', everySeconds: 300 } })
    vi.spyOn(engine.repository, 'mutateTask').mockRejectedValueOnce(new Error('本地写入失败'))
    const start = 'DTSTART;TZID=Asia/Shanghai:20261207T090000'
    const rrule = start + '\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE'
    await expect(engine.taskService.scheduleUpdate({ ...input, timing: { kind: 'rrule', rrule } })).rejects.toThrow('本地写入失败')
    const live = await schedule.view({ id: scheduleId })
    const view = vi.spyOn(schedule, 'view').mockResolvedValue({
      ...live, id: scheduleId, title: '定时', prompt: '', status: 'active',
      timing: { kind: 'rrule', rrule: start + '\r\nRRULE:BYDAY=WE,MO;INTERVAL=1;FREQ=WEEKLY' },
    })
    expect(await engine.taskService.reconcileSchedules()).toMatchObject({ settled: 1 })
    expect(engine.repository.requireTask(task.taskId).scheduleRef?.timing).toMatchObject({ kind: 'rrule', rrule })
    view.mockResolvedValue({ ...live, id: scheduleId, title: '定时', prompt: '', status: 'active',
      timing: { kind: 'every', every_seconds: 180 } })
    vi.spyOn(engine.repository, 'mutateTask').mockRejectedValueOnce(new Error('本地再次写入失败'))
    await expect(engine.taskService.scheduleUpdate({ ...input, timing: { kind: 'every', everySeconds: 600 } })).rejects.toThrow('本地再次写入失败')
    for (let count = 0; count < 4; count++) expect(await engine.taskService.reconcileSchedules()).toMatchObject({ ambiguous: 1 })
    expect(await engine.taskService.reconcileSchedules()).toMatchObject({ failed: 1 })
    expect(engine.taskService.scheduleOperations(SESSION_A, task.taskId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'failed_needs_user', reconcileAttempts: 5 }),
    ]))
    expect(await engine.taskService.reconcileSchedules()).toMatchObject({ checked: 0 })
    await engine.dispose()
  })
})

describe('v1.2.14 lifecycle and journal regressions', () => {
  it('blocks further reports and duplicate finish after releasing a blocked run', async () => {
    const { engine } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '阻塞恢复任务', steps: threeSteps() })
    const { run, steps } = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId })
    const input = { sessionId: SESSION_A, runId: run.runId, executionToken: run.executionToken }
    await engine.runService.finish({ ...input, status: 'blocked', summary: '等待输入' })
    expect(engine.repository.listActiveRuns()).toHaveLength(0)
    await expect(engine.runService.heartbeat(input)).rejects.toMatchObject({ code: 'TASK_STEP_ORDER_INVALID' })
    await expect(engine.runService.reportStep({ ...input, stepId: steps[0]!.stepId, action: 'started' }))
      .rejects.toMatchObject({ code: 'TASK_STEP_ORDER_INVALID' })
    await expect(engine.runService.finish({ ...input, status: 'blocked', summary: '再次提交' }))
      .rejects.toMatchObject({ code: 'TASK_STEP_ORDER_INVALID' })
    expect(engine.repository.getRun(run.runId)).toMatchObject({ summary: '等待输入', status: 'blocked' })
    await engine.dispose()
  })

  it('requires review for an agent-reported interruption and repairs a final write failure during ordinary scans', async () => {
    const { engine } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '中断收尾任务', steps: threeSteps() })
    const { run, steps } = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId })
    const input = { sessionId: SESSION_A, runId: run.runId, executionToken: run.executionToken }
    await engine.runService.reportStep({ ...input, stepId: steps[0]!.stepId, action: 'started' })
    const repo = engine.repository
    const original = repo.mutateRun.bind(repo)
    const mutate = vi.spyOn(repo, 'mutateRun')
      .mockImplementationOnce(original).mockRejectedValueOnce(new Error('写入暂不可用'))
    await expect(engine.runService.finish({ ...input, status: 'interrupted', summary: '执行方停止上报' })).rejects.toThrow('写入暂不可用')
    mutate.mockRestore()
    expect(repo.listActiveRuns()).toHaveLength(1)
    expect(repo.getRun(run.runId)).toMatchObject({ status: 'interrupted', needsUserConfirmation: true,
      interruptionRepairPending: true, interruptionReason: 'agent_reported', livenessEvidence: 'unverified' })
    expect(repo.getRun(run.runId)?.executionToken).toBeUndefined()
    await engine.runService.scanStale({ startup: false, sessionId: SESSION_A, opportunistic: true })
    expect(repo.getRun(run.runId)?.interruptionRepairPending).toBeUndefined()
    expect(repo.listActiveRuns()).toHaveLength(0)
    expect(repo.listSteps(run.runId)[0]).toMatchObject({ status: 'failed', failureCategory: 'external_side_effect' })
    await engine.dispose()
  })

  it('extends a timed out run from the time the user verified it alive', async () => {
    const { engine } = buildEngine({ defaultTimeoutMinutes: 5 })
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '超时核验任务', steps: threeSteps() })
    const { run } = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId })
    const aged = await engine.repository.mutateRun(run.runId, row => ({ ...row, startedAt: '2000-01-01T00:00:00.000Z', claimedAt: '2000-01-01T00:00:01.000Z' }))
    expect(engine.runService.attentionPage(SESSION_A, 20).items).toMatchObject([{ reason: 'timeout' }])
    const preview = engine.runService.livenessPreview(aged)!
    await engine.runService.verifyLiveness({ ...preview, sessionId: SESSION_A, taskId: task.taskId, runId: run.runId,
      decision: 'executor_running', requestId: 'confirmed-running', confirmed: true })
    expect(engine.repository.getRun(run.runId)).toMatchObject({ livenessEvidence: 'user_confirmed', manualAliveAt: expect.any(String) })
    expect(engine.runService.attentionPage(SESSION_A, 20).items).toEqual([])
    await engine.dispose()
  })

  it.each(['update', 'pause', 'resume', 'delete'] as const)('reconciles %s across a task revision without repeating host writes', async (action) => {
    const schedule = new FakeSchedule()
    const { engine } = buildEngine({}, undefined, schedule)
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '对账核验任务', steps: threeSteps() })
    const input = { sessionId: SESSION_A, taskId: task.taskId }
    const { scheduleId } = await engine.taskService.scheduleCreate({ ...input, timing: { kind: 'every', everySeconds: 300 } })
    if (action === 'resume') await engine.taskService.scheduleSetActive({ ...input, active: false })
    vi.spyOn(engine.repository, 'mutateTask').mockRejectedValueOnce(new Error('本地写入暂不可用'))
    const operation = action === 'delete' ? engine.taskService.scheduleDelete(input)
      : action === 'update' ? engine.taskService.scheduleUpdate({ ...input, timing: { kind: 'every', everySeconds: 600 } })
      : engine.taskService.scheduleSetActive({ ...input, active: action === 'resume' })
    await expect(operation).rejects.toThrow()
    const op = engine.taskService.scheduleOperations(SESSION_A, task.taskId).at(-1)!
    const latest = await engine.taskService.update({ ...input, title: '保留新标题',
      expectedRevision: engine.repository.requireTask(task.taskId).revision })
    for (let count = 0; count < 5; count++) await engine.taskService.reconcileSchedules()
    expect(engine.repository.getScheduleOp(op.operationId)?.status).toBe('failed_needs_user')
    const writesBefore = schedule.calls.filter(call => call.op === 'edit' || call.op === 'create').length
    const repaired = await engine.taskService.retryScheduleOperation({ ...input, operationId: op.operationId,
      expectedRevision: latest.revision, confirmed: true })
    expect(repaired.op.status).toBe('succeeded')
    expect(repaired.task.title).toBe('保留新标题')
    if (action === 'delete') expect(repaired.task.scheduleRef).toBeUndefined()
    else expect(repaired.task.scheduleRef).toMatchObject({ scheduleId, state: action === 'pause' ? 'paused' : 'active' })
    expect(schedule.calls.filter(call => call.op === 'edit' || call.op === 'create')).toHaveLength(writesBefore)
    await engine.dispose()
  })
})

describe('schedule journal retention and supersession', () => {
  it('closes a superseded update and retains the newer timing without another host write', async () => {
    const schedule = new FakeSchedule()
    const { engine } = buildEngine({}, undefined, schedule)
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '保留较新的规则', steps: threeSteps() })
    const input = { sessionId: SESSION_A, taskId: task.taskId }
    await engine.taskService.scheduleCreate({ ...input, timing: { kind: 'every', everySeconds: 300 } })
    vi.spyOn(engine.repository, 'mutateTask').mockRejectedValueOnce(new Error('本地写入失败'))
    await expect(engine.taskService.scheduleUpdate({ ...input, timing: { kind: 'every', everySeconds: 600 } })).rejects.toThrow()
    const op = engine.taskService.scheduleOperations(SESSION_A, task.taskId).at(-1)!
    await engine.repository.putScheduleOp({ ...op, createdAt: '2001-01-01T00:00:00.000Z',
      status: 'failed_needs_user', reconciledAt: op.updatedAt })
    const latest = await engine.taskService.scheduleUpdate({ ...input, timing: { kind: 'every', everySeconds: 900 } })
    const count = schedule.calls.filter(call => call.op === 'edit').length
    const result = await engine.taskService.retryScheduleOperation({ ...input, operationId: op.operationId,
      expectedRevision: latest.revision, confirmed: true })
    expect(result.op.status).toBe('failed')
    expect(result.task).toMatchObject({ revision: latest.revision, scheduleRef: { timing: { every_seconds: 900 } } })
    expect(schedule.calls.filter(call => call.op === 'edit')).toHaveLength(count)
    await engine.dispose()
  })

  it('prunes old settled rows but retains unresolved rows and their newer evidence', async () => {
    const { engine } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '对账记录保留期', steps: threeSteps() })
    const base = { taskId: task.taskId, ownerSessionId: SESSION_A, action: 'update' as const, status: 'succeeded' as const,
      createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-02T00:00:00.000Z', reconciledAt: '2020-01-02T00:00:00.000Z' }
    const repo = engine.repository
    await repo.putScheduleOp({ ...base, operationId: 'op_prune_old' })
    await repo.putScheduleOp({ ...base, operationId: 'op_prune_unresolved', status: 'failed_needs_user', createdAt: base.updatedAt })
    await repo.putScheduleOp({ ...base, operationId: 'op_prune_evidence', createdAt: base.updatedAt })
    await repo.pruneScheduleOps(90)
    expect(repo.listScheduleOps(task.taskId).map(op => op.operationId)).toEqual(['op_prune_unresolved', 'op_prune_evidence'])
    await engine.dispose()
  })

  it('does not let closed validation failures deadlock reconciliation or create reattachment', async () => {
    const schedule = new FakeSchedule()
    const { engine } = buildEngine({}, undefined, schedule)
    try {
      await engine.ready
      const task = await engine.taskService.create({ sessionId: SESSION_A, title: '校验失败不阻塞对账', steps: threeSteps() })
      const input = { sessionId: SESSION_A, taskId: task.taskId }
      await engine.taskService.scheduleCreate({ ...input, timing: { kind: 'every', everySeconds: 300 } })
      vi.spyOn(engine.repository, 'mutateTask').mockRejectedValueOnce(new Error('本地写入失败'))
      await expect(engine.taskService.scheduleSetActive({ ...input, active: false })).rejects.toThrow('本地写入失败')
      await expect(engine.taskService.scheduleUpdate({
        ...input, timing: { kind: 'at', at: '2020-01-01T00:00:00+08:00' },
      })).rejects.toMatchObject({ code: 'TASK_INVALID_ARGUMENTS' })

      expect(await engine.taskService.reconcileSchedules()).toMatchObject({ checked: 1, settled: 1, ambiguous: 0 })
      expect(engine.repository.requireTask(task.taskId).scheduleRef?.state).toBe('paused')

      // Verify create reattachment is also not blocked by a closed failed op.
      const second = await engine.taskService.create({ sessionId: SESSION_A, title: '重建关联不阻塞', steps: threeSteps() })
      vi.spyOn(engine.repository, 'mutateTask').mockRejectedValueOnce(new Error('本地写入失败'))
      await expect(engine.taskService.scheduleCreate({
        sessionId: SESSION_A, taskId: second.taskId, timing: { kind: 'every', everySeconds: 300 },
      })).rejects.toThrow('本地写入失败')
      const [createOp] = engine.taskService.scheduleOperations(SESSION_A, second.taskId)
      const edited = await engine.taskService.update({
        sessionId: SESSION_A, taskId: second.taskId, expectedRevision: 1, title: '修改后的标题',
      })
      await engine.repository.putScheduleOp({
        operationId: 'op_rejected_after_create',
        taskId: second.taskId,
        ownerSessionId: SESSION_A,
        taskRevision: edited.revision,
        action: 'create',
        status: 'failed',
        createdAt: new Date(Date.now() + 1000).toISOString(),
        updatedAt: new Date(Date.now() + 1000).toISOString(),
        reconciledAt: new Date(Date.now() + 1000).toISOString(),
      })
      const reattached = await engine.taskService.retryScheduleOperation({
        sessionId: SESSION_A, taskId: second.taskId, operationId: createOp!.operationId,
        expectedRevision: edited.revision, confirmed: true,
      })
      expect(reattached.op.status).toBe('succeeded')
      expect(reattached.task.scheduleRef).toBeDefined()
    } finally {
      await engine.dispose()
    }
  })

  it('reconciles orthogonal pause and update operations without losing either change', async () => {
    const schedule = new FakeSchedule()
    const { engine } = buildEngine({}, undefined, schedule)
    try {
      await engine.ready
      // Case 1: pause applied on host (local write failed) -> newer update succeeds -> manual retry repairs pause.
      const t1 = await engine.taskService.create({ sessionId: SESSION_A, title: '正交暂停与更新', steps: threeSteps() })
      await engine.taskService.scheduleCreate({ sessionId: SESSION_A, taskId: t1.taskId, timing: { kind: 'every', everySeconds: 300 } })
      vi.spyOn(engine.repository, 'mutateTask').mockRejectedValueOnce(new Error('本地写入失败'))
      await expect(engine.taskService.scheduleSetActive({ sessionId: SESSION_A, taskId: t1.taskId, active: false })).rejects.toThrow()
      const pauseOp = engine.taskService.scheduleOperations(SESSION_A, t1.taskId).at(-1)!
      const afterUpdate = await engine.taskService.scheduleUpdate({
        sessionId: SESSION_A, taskId: t1.taskId, timing: { kind: 'every', everySeconds: 600 },
      })
      const repairedPause = await engine.taskService.retryScheduleOperation({
        sessionId: SESSION_A, taskId: t1.taskId, operationId: pauseOp.operationId,
        expectedRevision: afterUpdate.revision, confirmed: true,
      })
      expect(repairedPause.op.status).toBe('succeeded')
      expect(repairedPause.task.scheduleRef).toMatchObject({ state: 'paused', timing: { every_seconds: 600 } })

      // Case 2: update applied on host (local write failed) -> newer pause succeeds -> manual retry repairs timing.
      const t2 = await engine.taskService.create({ sessionId: SESSION_A, title: '正交更新与暂停', steps: threeSteps() })
      await engine.taskService.scheduleCreate({ sessionId: SESSION_A, taskId: t2.taskId, timing: { kind: 'every', everySeconds: 300 } })
      vi.spyOn(engine.repository, 'mutateTask').mockRejectedValueOnce(new Error('本地写入失败'))
      await expect(engine.taskService.scheduleUpdate({
        sessionId: SESSION_A, taskId: t2.taskId, timing: { kind: 'every', everySeconds: 900 },
      })).rejects.toThrow()
      const updateOp = engine.taskService.scheduleOperations(SESSION_A, t2.taskId).at(-1)!
      const { task: afterPause } = await engine.taskService.scheduleSetActive({ sessionId: SESSION_A, taskId: t2.taskId, active: false })
      const repairedUpdate = await engine.taskService.retryScheduleOperation({
        sessionId: SESSION_A, taskId: t2.taskId, operationId: updateOp.operationId,
        expectedRevision: afterPause.revision, confirmed: true,
      })
      expect(repairedUpdate.op.status).toBe('succeeded')
      expect(repairedUpdate.task.scheduleRef).toMatchObject({ state: 'paused', timing: { every_seconds: 900 } })
    } finally {
      await engine.dispose()
    }
  })

  it('bounds retiredScheduleIds to the newest entries', () => {
    let ids: string[] | undefined
    for (let index = 0; index < MAX_RETIRED_SCHEDULE_IDS + 25; index += 1) {
      ids = appendRetiredScheduleId(ids, `sched_${index}`)
    }
    expect(ids).toHaveLength(MAX_RETIRED_SCHEDULE_IDS)
    expect(ids?.[0]).toBe('sched_25')
    expect(ids?.at(-1)).toBe(`sched_${MAX_RETIRED_SCHEDULE_IDS + 24}`)
  })
})

describe('E01 canonical schedule delivery', () => {
  it('grants one credential across offsets, terminal replay and engine restart', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({ sessionId: SESSION_A, title: '巡检', steps: threeSteps() })
    const times = [
      '2026-12-14T00:00:00Z',
      '2026-12-13T16:00:00-08:00',
      '2026-12-14T08:00:00.000+08:00',
      '2026-12-14T00:00:00.000000000Z',
    ]
    const input = { sessionId: SESSION_A, taskId: task.taskId, scheduleId: 'native-1' }
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => engine.runService.start({ ...input, occurrenceKey: times[i % 4] })),
    )
    expect(new Set(results.map(r => r.run.runId)).size).toBe(1)
    expect(results.filter(r => r.run.executionToken)).toHaveLength(1)
    expect(engine.repository.listRuns()).toHaveLength(1)
    expect(engine.repository.listSteps(results[0]!.run.runId)).toHaveLength(3)
    const run = results[0]!.run
    await engine.runService.finish({
      sessionId: SESSION_A,
      runId: run.runId,
      executionToken: run.executionToken,
      status: 'interrupted',
      summary: 'test',
    })
    await engine.dispose()
    const next = buildEngine({}, domain).engine
    await next.ready
    expect(await next.runService.start({ ...input, occurrenceKey: times[1] })).toMatchObject({
      deduplicated: true,
      run: { runId: run.runId },
    })
    await expect(next.runService.start({ ...input, occurrenceKey: '2026-02-30T00:00:00Z' })).rejects.toMatchObject(
      { code: 'TASK_INVALID_ARGUMENTS' },
    )
    await next.dispose()
  })
})

describe('E02 replay floor', () => {
  it('advances only on deletion and survives a longer retention period', async () => {
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      const { engine, domain } = buildEngine()
      await engine.ready
      const task = await engine.taskService.create({
        sessionId: SESSION_A,
        title: '周期巡检',
        steps: threeSteps(),
      })
      const base = { sessionId: SESSION_A, taskId: task.taskId }
      const rule = await engine.taskService.scheduleCreate({
        ...base,
        timing: { kind: 'every', everySeconds: 60 },
      })
      const input = { ...base, scheduleId: rule.scheduleId, occurrenceKey: '2026-01-01T00:00:00Z', defer: true }
      const { run } = await engine.runService.start(input)
      await engine.runService.cancelQueued(SESSION_A, task.taskId, run.runId)
      const before = engine.repository.requireTask(task.taskId)
      for (const day of [89, 90]) {
        vi.setSystemTime(new Date(Date.UTC(2026, 0, 1 + day)))
        expect((await engine.runService.prune()).runsDeleted).toBe(0)
      }
      vi.setSystemTime(new Date('2026-04-02T00:00:00Z'))
      vi.spyOn(engine.repository.tasks, 'update').mockRejectedValueOnce(new Error('interrupted'))
      await expect(engine.runService.prune()).rejects.toThrow()
      expect(engine.repository.listSteps(run.runId)).toHaveLength(3)
      expect((await engine.runService.prune()).runsDeleted).toBe(1)
      expect(engine.repository.requireTask(task.taskId)).toMatchObject({
        updatedAt: before.updatedAt,
        revision: before.revision,
        scheduleRef: { replayFloorAt: '2026-01-02T00:00:00.000Z' },
      })
      await engine.dispose()
      const next = buildEngine({ historyRetentionDays: 365 }, domain).engine
      await next.ready
      for (const occurrenceKey of [input.occurrenceKey, '2026-01-01T23:59:59.999999999Z', 'legacy-key']) {
        await expect(next.runService.start({ ...input, occurrenceKey })).rejects.toMatchObject({
          code: 'TASK_PERMISSION_DENIED',
          retryable: false,
        })
      }
      expect((await next.runService.start({ ...input, occurrenceKey: '2026-01-02T00:00:00Z' })).deduplicated).toBe(
        false,
      )
      await next.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('scheduled creation crash evidence', () => {
  it.each(['putSteps', 'insertRun', 'putRunIndex', 'commitIdempotency'] as const)(
    'recovers after failure before %s',
    async method => {
      const { engine, domain } = buildEngine()
      await engine.ready
      const task = await engine.taskService.create({
        sessionId: SESSION_A,
        title: '写入中断',
        steps: threeSteps(),
      })
      const input = {
        sessionId: SESSION_A,
        taskId: task.taskId,
        scheduleId: 'rule-native',
        occurrenceKey: '2026-12-14T00:00:00Z',
        defer: true,
      }
      vi.spyOn(engine.repository, method).mockRejectedValueOnce(new Error('simulated crash'))
      await expect(engine.runService.start(input)).rejects.toThrow()
      await expect(engine.runService.start(input)).rejects.toMatchObject({
        code: 'TASK_STORAGE_ERROR',
        retryable: false,
      })
      await engine.dispose()
      const next = buildEngine({}, domain).engine
      await next.ready
      const result = await next.runService.start({ ...input, occurrenceKey: '2026-12-14T08:00:00+08:00' })
      expect(result.deduplicated).toBe(method === 'putRunIndex' || method === 'commitIdempotency')
      expect(next.repository.listRuns()).toHaveLength(1)
      expect(next.repository.listSteps(result.run.runId)).toHaveLength(3)
      expect(next.recheckIntegrity()?.ok).toBe(true)
      await next.dispose()
    },
  )
  it('keeps ambiguous legacy evidence and limits the freeze to scheduled starts for this task', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const task = await engine.taskService.create({
      sessionId: SESSION_A,
      title: '旧占位核验',
      steps: threeSteps(),
    })
    const key = 'schedule:sha256:legacy'
    const at = new Date().toISOString()
    await engine.repository.reserveIdempotency({
      taskId: task.taskId,
      key,
      ownerSessionId: SESSION_A,
      at,
      runId: 'run_orphan',
    })
    await engine.dispose()
    const next = buildEngine({}, domain).engine
    await next.ready
    const input = { sessionId: SESSION_A, taskId: task.taskId }
    await expect(
      next.runService.start({ ...input, scheduleId: 'native', occurrenceKey: at }),
    ).rejects.toMatchObject({ code: 'TASK_STORAGE_ERROR', retryable: false })
    expect(next.repository.getIdempotency(task.taskId, key)).toBeDefined()
    expect(next.recheckIntegrity(SESSION_A)?.issues).toContainEqual(
      expect.objectContaining({ kind: 'idempotency-drift', severity: 'manual' }),
    )
    expect(next.recheckIntegrity(SESSION_B)?.issues).toEqual([])
    expect((await next.runService.start(input)).deduplicated).toBe(false)
    await next.dispose()
  })
})

describe('historical schedule evidence', () => {
  it.each(['legacy', 'duplicate', 'ambiguous', 'misdirected'] as const)(
    'preserves %s evidence on restart',
    async mode => {
      const { engine, domain } = buildEngine()
      await engine.ready
      const task = await engine.taskService.create({
        sessionId: SESSION_A,
        title: '历史数据',
        steps: threeSteps(),
      })
      const input = {
        sessionId: SESSION_A,
        taskId: task.taskId,
        scheduleId: 'legacy-rule',
        occurrenceKey: '2026-12-14T00:00:00Z',
        defer: true,
      }
      const repo = engine.repository
      const { run } = await engine.runService.start(input)
      await engine.runService.cancelQueued(SESSION_A, task.taskId, run.runId)
      const row = repo.requireRun(run.runId)
      if (mode === 'misdirected') {
        const manual = await engine.runService.start({ sessionId: SESSION_A, taskId: task.taskId, defer: true })
        await repo.idempotency.update(idempotencyKeyOf(task.taskId, run.idempotencyKey!), r => ({
          ...r,
          runId: manual.run.runId,
        }))
      } else {
        const old = {
          ...row,
          idempotencyKey: 'schedule:legacy-raw',
          occurrenceKey: mode === 'ambiguous' ? '2026-12-14T00:00:00.0000000000Z' : '2026-12-14T08:00:00+08:00',
        }
        if (mode === 'duplicate') {
          const copy = { ...old, runId: 'run_legacy_conflict' }
          await repo.insertRun(copy)
          await repo.putSteps(repo.listSteps(run.runId).map(s => ({ ...s, runId: copy.runId })))
        } else {
          await repo.releaseIdempotency(task.taskId, run.idempotencyKey!)
          await repo.runs.update(run.runId, () => old)
        }
      }
      await engine.dispose()
      const next = buildEngine({}, domain).engine
      await next.ready
      try {
        if (mode === 'legacy') {
          expect(await next.runService.start(input)).toMatchObject({
            deduplicated: true,
            run: { runId: run.runId, executionToken: undefined },
          })
        } else {
          await expect(next.runService.start(input)).rejects.toMatchObject({
            code: 'TASK_STORAGE_ERROR',
            retryable: false,
          })
          expect(
            next.recheckIntegrity()?.issues.some(i => i.kind === 'idempotency-drift' && i.severity === 'manual'),
          ).toBe(true)
          expect(next.recheckIntegrity(SESSION_B)?.issues).toHaveLength(0)
        }
        expect(next.repository.listRuns()).toHaveLength(mode === 'legacy' || mode === 'ambiguous' ? 1 : 2)
      } finally {
        await next.dispose()
      }
    },
  )

  it('finishes a partial cascade after restart even when retention increased', async () => {
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    try {
      const { engine, domain } = buildEngine()
      await engine.ready
      const task = await engine.taskService.create({
        sessionId: SESSION_A,
        title: '清理中断',
        steps: threeSteps(),
      })
      const base = { sessionId: SESSION_A, taskId: task.taskId }
      const rule = await engine.taskService.scheduleCreate({
        ...base,
        timing: { kind: 'every', everySeconds: 60 },
      })
      const input = { ...base, scheduleId: rule.scheduleId, occurrenceKey: '2026-01-01T00:00:00Z', defer: true }
      const { run } = await engine.runService.start(input)
      await engine.runService.cancelQueued(SESSION_A, task.taskId, run.runId)
      vi.setSystemTime(new Date('2026-04-02T00:00:00Z'))
      vi.spyOn(engine.repository, 'deleteRunIndex').mockRejectedValueOnce(new Error('crash'))
      await expect(engine.runService.prune()).rejects.toThrow()
      expect(engine.repository.listSteps(run.runId)).toHaveLength(0)
      expect(engine.repository.requireRun(run.runId).pruneCutoff).toBe('2026-01-02T00:00:00.000Z')
      await engine.dispose()
      const next = buildEngine({ historyRetentionDays: 365 }, domain).engine
      await next.ready
      expect(next.repository.listRuns()).toHaveLength(0)
      expect(next.repository.idempotency.size).toBe(0)
      await expect(next.runService.start(input)).rejects.toMatchObject({
        code: 'TASK_PERMISSION_DENIED',
        retryable: false,
      })
      await next.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

it('E02 resumes the schema 2 anchor and keeps the larger floor across stale rule writes', async () => {
  const { engine, domain } = buildEngine()
  await engine.ready
  const task = await engine.taskService.create({ sessionId: SESSION_A, title: '旧版升级', steps: threeSteps() })
  const base = { sessionId: SESSION_A, taskId: task.taskId }
  const rule = await engine.taskService.scheduleCreate({ ...base, timing: { kind: 'every', everySeconds: 60 } })
  const before = engine.repository.requireTask(task.taskId)
  const anchor = '2026-01-01T00:00:00.000Z'
  const meta = engine.repository.readMetaState()!
  const ledger = { ...meta.appliedMigrations }
  delete ledger['floor-v1-complete']
  await engine.repository.writeMetaState({ ...meta, appliedMigrations: { ...ledger, 'floor-v1-anchor': anchor } })
  await engine.dispose()
  const next = buildEngine({ historyRetentionDays: 1 }, domain).engine
  await next.ready
  const repo = next.repository
  expect(repo.requireTask(task.taskId)).toMatchObject({
    revision: before.revision,
    updatedAt: before.updatedAt,
    scheduleRef: { replayFloorAt: anchor },
  })
  await repo.protectSchedule(task.taskId, rule.scheduleId, '2026-01-02T00:00:00.000Z')
  await repo.mutateTask(task.taskId, before.revision, current => ({
    ...current,
    title: '新标题',
    scheduleRef: before.scheduleRef,
  }))
  expect(repo.requireTask(task.taskId).scheduleRef?.replayFloorAt).toBe('2026-01-02T00:00:00.000Z')
  await expect(repo.protectSchedule(task.taskId, 'other-rule', '2026-01-03T00:00:00Z')).rejects.toMatchObject({
    code: 'TASK_REVISION_CONFLICT',
  })
  await next.dispose()
})

it('E01 denies a direct queued claim when the reservation contradicts the original owner', async () => {
  const {engine,domain} = buildEngine()
  await engine.ready
  const {taskId} = await engine.taskService.create({sessionId:SESSION_A,title:'核对排队记录',steps:threeSteps()})
  const {run} = await engine.runService.start({
    sessionId:SESSION_A,taskId,scheduleId:'rule-1',occurrenceKey:new Date().toISOString(),defer:true,
  })
  const key = idempotencyKeyOf(taskId, run.idempotencyKey!)
  await engine.repository.idempotency.update(key, row => ({...row,ownerSessionId:SESSION_B}))
  await engine.dispose()
  const next = buildEngine({},domain).engine
  await next.ready
  try {
    await expect(next.runService.begin({sessionId:SESSION_A,runId:run.runId})).rejects.toMatchObject({
      code:'TASK_STORAGE_ERROR',retryable:false,
    })
    expect(next.repository.requireRun(run.runId).executionToken).toBeUndefined()
    expect(next.repository.idempotency.get(key)?.ownerSessionId).toBe(SESSION_B)
    expect(next.recheckIntegrity(SESSION_B)?.issues).toHaveLength(0)
  } finally { await next.dispose() }
})

describe('December audit: schedule evidence', () => {
  it('rejects schedule-prefixed manual keys and retries only proven empty reservations', async () => {
    const { engine } = buildEngine()
    await engine.ready
    try {
      const { taskId } = await engine.taskService.create({ sessionId: SESSION_A, title: '检查占位', steps: threeSteps() })
      const base = { sessionId: SESSION_A, taskId }
      await expect(engine.runService.start({ ...base, idempotencyKey: 'schedule:manual' }))
        .rejects.toMatchObject({ code: 'TASK_INVALID_ARGUMENTS' })
      const input = { ...base, scheduleId: 'external', occurrenceKey: new Date().toISOString() }
      vi.spyOn(engine.repository, 'reserveIdempotency').mockRejectedValueOnce(new Error('busy'))
      await expect(engine.runService.start(input)).rejects.toThrow('busy')
      expect((await engine.runService.start(input)).deduplicated).toBe(false)
      expect((await engine.runService.start(input)).deduplicated).toBe(true)
    } finally { await engine.dispose() }
  })

  it('recognizes an existing opaque legacy occurrence while rejecting unseen managed opaque keys', async () => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const { taskId } = await engine.taskService.create({ sessionId: SESSION_A, title: '旧版触发', steps: threeSteps() })
    const base = { sessionId: SESSION_A, taskId }
    const { scheduleId } = await engine.taskService.scheduleCreate({ ...base, timing: { kind: 'every', everySeconds: 60 } })
    const { run } = await engine.runService.start({ ...base, scheduleId, occurrenceKey: new Date().toISOString(), defer: true })
    await engine.runService.cancelQueued(SESSION_A, taskId, run.runId)
    const repo = engine.repository
    const occurrenceKey = 'occ_legacy_001'
    const idempotencyKey = 'schedule:' + scheduleId + ':' + occurrenceKey
    const row = repo.getIdempotency(taskId, run.idempotencyKey!)!
    await repo.releaseIdempotency(taskId, run.idempotencyKey!)
    await repo.runs.update(run.runId, old => ({ ...old, occurrenceKey, idempotencyKey }))
    await repo.idempotency.put(idempotencyKeyOf(taskId, idempotencyKey), { ...row, idempotencyKey })
    await engine.dispose()
    const next = buildEngine({}, domain).engine
    await next.ready
    try {
      expect(next.recheckIntegrity()?.ok).toBe(true)
      expect(await next.runService.start({ ...base, scheduleId, occurrenceKey }))
        .toMatchObject({ deduplicated: true, run: { runId: run.runId, executionToken: undefined } })
      await expect(next.runService.start({ ...base, scheduleId, occurrenceKey: 'occ_other' }))
        .rejects.toMatchObject({ code: 'TASK_PERMISSION_DENIED' })
    } finally { await next.dispose() }
  })

  it.each(['replayFloorAt', 'acceptOccurrencesFrom'])('isolates a malformed %s during first upgrade', async field => {
    const { engine, domain } = buildEngine()
    await engine.ready
    const { taskId } = await engine.taskService.create({ sessionId: SESSION_A, title: '损坏规则', steps: threeSteps() })
    const { scheduleId } = await engine.taskService.scheduleCreate({ sessionId: SESSION_A, taskId, timing: { kind: 'every', everySeconds: 60 } })
    const repo = engine.repository
    const current = repo.requireTask(taskId)
    const bad = { ...current, scheduleRef: { ...current.scheduleRef!, [field]: '2026-02-30T00:00:00.000Z' } }
    domain.table(TABLES.tasks).seed(taskId, bad)
    const meta = repo.readMetaState()!
    const ledger = { ...meta.appliedMigrations }
    delete ledger['floor-v1-complete']
    await repo.writeMetaState({ ...meta, appliedMigrations: ledger })
    await engine.dispose()
    const next = buildEngine({}, domain).engine
    await next.ready
    try {
      expect(next.recheckIntegrity(SESSION_A)?.ok).toBe(false)
      expect(next.recheckIntegrity(SESSION_B)?.ok).toBe(true)
      await expect(next.runService.start({ taskId, sessionId: SESSION_A, scheduleId, occurrenceKey: new Date().toISOString() })).rejects.toMatchObject({ retryable: false })
      const other = await next.taskService.create({ sessionId: SESSION_B, title: '健康任务', steps: threeSteps() })
      expect((await next.runService.start({ sessionId: SESSION_B, taskId: other.taskId })).deduplicated).toBe(false)
    } finally { await next.dispose() }
  })
})

it('prioritizes a pending cascade behind 205 ordinary expired rows within a single 200-row batch', async () => {
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  try {
    const {engine, domain} = buildEngine()
    await engine.ready
    const { taskId } = await engine.taskService.create({ sessionId: SESSION_A, title: '优先续删', steps: threeSteps() })
    const base = {sessionId: SESSION_A, taskId}
    const { scheduleId } = await engine.taskService.scheduleCreate({ ...base, timing: { kind: 'every', everySeconds: 60 } })
    const repo = engine.repository
    const first = (await engine.runService.start({...base, defer: true})).run
    await engine.runService.cancelQueued(SESSION_A, taskId, first.runId)
    const row = repo.requireRun(first.runId)
    const steps = repo.listSteps(first.runId)
    for (let i = 1; i < 205; i++) {
      const runId = 'run_expired_' + i
      await repo.insertRun({...row,runId})
      await repo.putSteps(steps.map(step => ({...step,runId})))
    }
    const last = (await engine.runService.start({...base,scheduleId,occurrenceKey:new Date().toISOString(),defer:true})).run
    await engine.runService.cancelQueued(SESSION_A,taskId,last.runId)
    const pruneCutoff = '2026-01-02T00:00:00.000Z'
    await repo.protectSchedule(taskId,scheduleId,pruneCutoff)
    await repo.runs.update(last.runId, current => ({...current,pruneCutoff}))
    await repo.deleteSteps(last.runId)
    await engine.dispose()
    vi.setSystemTime(new Date('2026-04-02T00:00:00Z'))
    const next = buildEngine({},domain).engine
    await next.ready
    expect(next.repository.getRun(last.runId)).toBeUndefined()
    expect(next.repository.listRuns()).toHaveLength(6)
    expect(next.recheckIntegrity()?.ok).toBe(true)
    await next.dispose()
  } finally {vi.useRealTimers()}
})
