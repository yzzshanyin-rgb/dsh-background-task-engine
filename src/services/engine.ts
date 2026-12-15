import { daysAgoIso } from '../utils/time.js'
import { invalidProtection } from '../domain/records.js'
import { parseInstant } from '../utils/occurrence.js'
/**
 * TaskEngine: composition root for the plugin (PRD 8.2, 8.4, FR-012, 1.2.0 §5).
 *
 * Startup sequence (all failures are explicit, never silent):
 *   1. open the StorageDomain declared in src/storage/spec.ts
 *   2. run idempotent migrations from the persisted ledger
 *   3. verify record integrity (runs reference tasks, steps belong to runs)
 *   4. reconcile schedule journals a previous process left open
 *   5. record this instance and scan activity. Interruption requires verified
 *      executor termination, including during startup
 *   6. prune terminal runs older than `historyRetentionDays`
 *
 * If step 1 fails the `ready` promise rejects and every tool returns
 * TASK_STORAGE_ERROR — the plugin does not fall back to in-memory storage
 * (PRD 16.3).
 */

import { randomUUID } from 'node:crypto'
import type { ExecutorLivenessAdapter } from './liveness.js'
import { optionalService, type HostContextLike, type DomainLike, type ScheduleServiceLike } from '../host.js'
import { TaskEngineError } from '../errors.js'
import type { EngineConfig } from '../config.js'
import { SCHEMA_VERSION, globalStateSchema, runRecordSchema, runStepRecordSchema, taskRecordSchema } from '../domain/records.js'
import { Repository } from '../storage/repository.js'
import {
  MIGRATIONS,
  UNIT_NAME_PATTERN,
  createDomainSpec,
  runMigrations,
  verifyIntegrity,
  type IntegrityReport,
} from '../storage/spec.js'
import { AuditTrail } from './audit.js'
import { ScheduleAdapter } from './schedule-adapter.js'
import { ScheduleLedger } from './schedule-ledger.js'
import { TaskService } from './task-service.js'
import { RunService } from './run-service.js'
import { ExecutionDispatchService, type ExecutionDispatchAdapter } from './execution-dispatch.js'
import { nowIso } from '../utils/time.js'
import { KeyedMutex } from '../utils/mutex.js'

export type IntegrityStatus = 'ok' | 'issues' | 'unknown'

export interface EngineDiagnostics {
  storageAvailable: boolean
  scheduleAvailable: boolean
  activeRunCount: number
  blockedRunCount: number
  interruptedRunCount: number
  schemaVersion: number
  taskCount: number
  runCount: number
  lastRecoveryScanAt?: string
  lastPruneAt?: string
  lastScheduleReconcileAt?: string
  staleRunsInterrupted: number
  staleRunsSuspected: number
  unsettledScheduleOps: number
  needsUserScheduleOps: number
  integrityStatus: IntegrityStatus
  integrity: IntegrityReport | null
  migrations: { applied: string[]; skipped: string[] } | null
  lastError?: string
}

export class TaskEngine {
  readonly instanceId = randomUUID()
  private readonly startedAt: string
  private instanceRecorded = false
  readonly config: EngineConfig
  readonly ready: Promise<void>

  private domain?: DomainLike
  private repo?: Repository
  private audit?: AuditTrail
  private schedules?: ScheduleAdapter
  private ledger?: ScheduleLedger
  private tasks?: TaskService
  private runs?: RunService
  private execution?: ExecutionDispatchService
  private initError?: TaskEngineError
  private boardFence = false
  private disposed = false

  private readonly diagnostics: EngineDiagnostics = {
    storageAvailable: false,
    scheduleAvailable: false,
    activeRunCount: 0,
    blockedRunCount: 0,
    interruptedRunCount: 0,
    schemaVersion: SCHEMA_VERSION,
    taskCount: 0,
    runCount: 0,
    staleRunsInterrupted: 0,
    staleRunsSuspected: 0,
    unsettledScheduleOps: 0,
    needsUserScheduleOps: 0,
    integrityStatus: 'unknown',
    integrity: null,
    migrations: null,
  }

  constructor(
    private readonly ctx: HostContextLike,
    config: EngineConfig,
    private readonly now: () => string = nowIso,
    private readonly executionAdapter?: ExecutionDispatchAdapter,
    readonly livenessAdapter?: ExecutorLivenessAdapter,
  ) {
    this.startedAt = this.now()
    this.config = config
    this.schedules = new ScheduleAdapter(() => optionalService<ScheduleServiceLike>(ctx, 'schedule'), { warn: (...args: unknown[]) => ctx.logger?.warn?.(...args) })
    this.diagnostics.scheduleAvailable = this.schedules.available
    this.ready = this.init()
    if (!this.schedules.available) {
      ctx.inject(['schedule'], () => {
        void this.ready.then(async () => {
          if (this.disposed || !this.ledger || !this.scheduleAdapter.available) return
          const report = await this.ledger.reconcile()
          this.diagnostics.lastScheduleReconcileAt = report.checkedAt
        }).catch((error: unknown) => ctx.logger?.warn?.('[background-task-engine] 定时对账未完成', error))
      })
    }
  }

  private async initializeReplayFloor() {
    const repo = this.repo!
    const meta = repo.readMetaState()!
    const ledger = meta.appliedMigrations
    if (ledger['floor-v1-complete']) return
    const targets = repo.listTasks().filter(t => t.scheduleRef)
    const stamp =
      ledger['floor-v1-anchor'] ?? daysAgoIso(this.config.historyRetentionDays.get(), Date.parse(this.now()))
    if (!parseInstant(stamp)) throw new TaskEngineError('TASK_STORAGE_ERROR', '升级保护时间无效')
    if (!ledger['floor-v1-anchor']) {
      this.ctx.logger?.info?.(
        '[background-task-engine] 首次建立定时保护下界 / Initial replay floor: ' +
          stamp +
          ', rules=' +
          targets.length,
      )
      await repo.writeMetaState({ ...meta, appliedMigrations: { ...ledger, 'floor-v1-anchor': stamp } })
    }
    for (const task of targets) {
      if (invalidProtection(task.scheduleRef)) continue // quarantined by integrity diagnostics
      await repo.protectSchedule(task.taskId, task.scheduleRef!.scheduleId, stamp)
    }
    await repo.writeMetaState({
      ...meta,
      appliedMigrations: { ...ledger, 'floor-v1-anchor': stamp, 'floor-v1-complete': this.now() },
    })
  }

  private async init(): Promise<void> {
    const facility = this.ctx.storageDomain
    if (!facility || typeof facility.open !== 'function') {
      throw new TaskEngineError(
        'TASK_STORAGE_ERROR',
        '未挂载 ctx.storageDomain：dsh-background-task-engine 拒绝启动，也不会降级为内存存储。请确认宿主已启用 StorageDomain（base bundle 配置 storage-domain backend=json）。',
      )
    }
    try {
      const spec = createDomainSpec() as { name: string; tables: Record<string, unknown> }
      // Fail loudly before touching the backend if the declaration itself is
      // invalid for this host version (cheap, and names the exact field).
      for (const unitName of [spec.name, ...Object.keys(spec.tables)]) {
        if (!UNIT_NAME_PATTERN.test(unitName)) {
          throw new TaskEngineError(
            'TASK_STORAGE_ERROR',
            `存储单元名 ${unitName} 不合法：宿主要求 /^[a-z][a-z0-9_]*$/（不允许连字符）`,
          )
        }
      }
      const domain = await facility.open(spec)
      this.domain = domain
      this.repo = new Repository(domain, () => new Date(this.now()))
      this.audit = new AuditTrail(this.ctx, this.ctx.logger)
      const ownerLock = new KeyedMutex()
      this.ledger = new ScheduleLedger(this.repo, this.schedules!, this.audit, () => new Date(this.now()), ownerLock)
      const runs = new RunService(this.repo, this.config, this.audit, () => new Date(this.now()), ownerLock, this.instanceId, this.livenessAdapter)
      this.runs = runs
      this.tasks = new TaskService(this.repo, this.config, this.audit, this.schedules!, this.ledger, this.now, ownerLock,
        sessionId => runs.expireQueuedRuns(sessionId))
      this.execution = new ExecutionDispatchService(this.repo, this.runs, this.config, this.audit, this.now, this.executionAdapter)

      this.diagnostics.migrations = await runMigrations(domain, MIGRATIONS, () => new Date(this.now()), (message) =>
        this.ctx.logger?.info?.(message),
      )
      this.recheckIntegrity()
      await this.initializeReplayFloor()
      await this.runs.recoverCreations()
      await this.runs.repairInterruptions()
      await this.repo.recoverScheduleTests(this.config.historyRetentionDays.get())
      await this.repo.pruneBoardRunRequests(this.config.historyRetentionDays.get())

      this.diagnostics.taskCount = this.repo.listTasks().length
      this.diagnostics.runCount = this.repo.listRuns().length

      // Journals first: a half-finished schedule mutation changes what the
      // stale-run scan should consider recoverable, so settle them before it.
      const reconcile = await this.ledger.reconcile()
      this.diagnostics.lastScheduleReconcileAt = reconcile.checkedAt
      this.diagnostics.unsettledScheduleOps = reconcile.ambiguous
      if (reconcile.checked > 0) {
        this.ctx.logger?.info?.(
          `[background-task-engine] schedule reconcile: checked=${reconcile.checked} settled=${reconcile.settled} ambiguous=${reconcile.ambiguous} failed=${reconcile.failed}`,
        )
      }

      await this.repo.saveEngineInstance({ instanceId: this.instanceId, startedAt: this.startedAt, shutdownType: 'unknown' })
      this.instanceRecorded = true
      this.audit.record({ name: 'task.engine.instance', instanceId: this.instanceId, to: 'started' })
      const recovery = await this.runs.scanStale({ startup: true })
      this.diagnostics.lastRecoveryScanAt = this.now()
      this.diagnostics.staleRunsInterrupted = recovery.interrupted
      this.diagnostics.staleRunsSuspected = recovery.suspected
      this.ctx.logger?.info?.(
        `[background-task-engine] startup scan: examined=${recovery.scanned} interrupted=${recovery.interrupted}`,
      )

      const pruned = await this.runs.prune()
      this.diagnostics.lastPruneAt = this.now()
      if (pruned.runsDeleted > 0 || pruned.stepsDeleted > 0) {
        this.ctx.logger?.info?.(
          `[background-task-engine] prune removed ${pruned.runsDeleted} runs / ${pruned.stepsDeleted} step records`,
        )
      }
      await this.repo.pruneScheduleOps(this.config.historyRetentionDays.get())
      await this.repo.pruneEngineInstances(this.config.historyRetentionDays.get(), this.instanceId)
      this.recheckIntegrity()
      this.refreshCounters()
      this.diagnostics.storageAvailable = true
    } catch (error) {
      const taskError =
        error instanceof TaskEngineError ? error : new TaskEngineError('TASK_STORAGE_ERROR', `存储初始化失败：${error instanceof Error ? error.message : String(error)}`)
      this.initError = taskError
      this.diagnostics.lastError = taskError.message
      throw taskError
    }
  }

  /** Wait for startup to finish; throws a TaskEngineError when storage is unavailable. */
  async waitReady(): Promise<void> {
    await this.ready
  }

  get taskService(): TaskService {
    if (!this.tasks) {
      throw new TaskEngineError('TASK_STORAGE_ERROR', '插件尚未完成存储初始化，无法执行任务操作')
    }
    return this.tasks
  }

  get runService(): RunService {
    if (!this.runs) {
      throw new TaskEngineError('TASK_STORAGE_ERROR', '插件尚未完成存储初始化，无法执行运行操作')
    }
    return this.runs
  }

  /** TaskService may be used for schedule-only operations; storage must be ready. */
  get scheduleAdapter(): ScheduleAdapter {
    if (!this.schedules) throw new TaskEngineError('TASK_STORAGE_ERROR', '插件尚未初始化')
    return this.schedules
  }

  get executionDispatch(): ExecutionDispatchService {
    if (!this.execution) throw new TaskEngineError('TASK_STORAGE_ERROR', '插件尚未完成存储初始化')
    return this.execution
  }

  get repository(): Repository {
    if (!this.repo) throw new TaskEngineError('TASK_STORAGE_ERROR', '插件尚未完成存储初始化')
    return this.repo
  }

  /** True when board routes are protected by the same-origin fence. */
  get boardFenceActive(): boolean {
    return this.boardFence
  }

  /** Set by the plugin entry once the routes are registered behind the fence. */
  markBoardFenceActive(): void {
    this.boardFence = true
  }

  get startupError(): TaskEngineError | undefined {
    return this.initError
  }

  /**
   * Diagnostics for one caller.
   *
   * Every number is read from the persisted tables at call time — never from a
   * cached snapshot — so a report can be trusted as "what the store says now".
   */
  async diagnosticsFor(sessionId: string): Promise<EngineDiagnostics> {
    if (!this.repo) {
      return { ...this.diagnostics, activeRunCount: 0, blockedRunCount: 0, interruptedRunCount: 0 }
    }
    // Counts are derived from persisted rows on every call: a cached counter would
    // report a healthy engine while the store says otherwise (PRD module 5).
    const runs = this.repo.listRunsByOwner(sessionId)
    const now = new Date(this.now())
    const activeRunCount = runs.filter(run => this.runService.isLiveRun(run, now)).length
    const blockedRunCount = runs.filter((run) => run.status === 'blocked').length
    const interruptedRunCount = runs.filter((run) => run.status === 'interrupted').length
    const operations = this.repo.listScheduleOps().filter(op => op.ownerSessionId === sessionId)
    const unsettled = operations.filter(op => op.status !== 'succeeded' && op.reconciledAt === undefined).length
    const needsUser = operations.filter(op => op.status === 'failed_needs_user').length
    const taskCount = this.repo.listTasksByOwner(sessionId).filter((task) => task.status !== 'archived').length
    const integrity = this.scopeIntegrity(this.diagnostics.integrity, sessionId)
    return {
      ...this.diagnostics,
      staleRunsInterrupted: runs.filter(run => run.status === 'interrupted' && run.staleDetectedAt !== undefined).length,
      staleRunsSuspected: runs.filter(run => run.status === 'running' && run.staleDetectedAt !== undefined).length,
      integrity,
      lastRecoveryScanAt: this.repo.readMetaState()?.lastRecoveryScanAt ?? this.diagnostics.lastRecoveryScanAt,
      scheduleAvailable: this.scheduleAdapter.available,
      integrityStatus: integrity === null ? 'unknown' : integrity.ok ? 'ok' : 'issues',
      taskCount,
      runCount: runs.length,
      activeRunCount,
      blockedRunCount,
      interruptedRunCount,
      unsettledScheduleOps: unsettled,
      needsUserScheduleOps: needsUser,
    }
  }

  executionCapabilities() {
    return {
      ...(this.execution?.capabilities() ?? { autoDispatchAvailable: false, composerAvailable: false }),
      executorLivenessAvailable: this.livenessAdapter !== undefined,
      livenessVerification: this.livenessAdapter ? 'host-or-manual' : 'manual',
    }
  }

  integrityForSession(sessionId: string) {
    return this.scopeIntegrity(this.diagnostics.integrity, sessionId)
  }

  /** Re-verify integrity on demand (used by the status tool and the UI). */
  recheckIntegrity(sessionId?: string): IntegrityReport | null {
    if (!this.domain) return null
    const report = verifyIntegrity(this.domain)
    this.diagnostics.integrity = report
    this.diagnostics.integrityStatus = report.issues.length === 0 ? 'ok' : 'issues'
    return sessionId === undefined ? report : this.scopeIntegrity(report, sessionId)
  }

  private scopeIntegrity(report: IntegrityReport | null, sessionId: string): IntegrityReport | null {
    if (!report || !this.repo) return null
    const repo = this.repo
    const issues = report.issues.filter((issue) => {
      if (issue.ownerSessionId !== undefined) return issue.ownerSessionId === sessionId
      const run = issue.runId === undefined ? undefined : repo.getRun(issue.runId)
      const task = issue.taskId === undefined ? undefined : repo.getTask(issue.taskId)
      if (run && repo.getTask(run.taskId)?.ownerSessionId !== run.taskOwnerSessionId) return false
      return (run?.taskOwnerSessionId ?? task?.ownerSessionId) === sessionId
    })
    const runs = repo.listRunsByOwner(sessionId)
    return {
      issues,
      ok: issues.length === 0,
      runCount: runs.length,
      taskCount: repo.listTasksByOwner(sessionId).length,
      stepCount: repo.countStepsForRuns(new Set(runs.map(run => run.runId))),
    }
  }

  /** Recompute the cached counters without touching persistence. */
  refreshCounters(): void {
    if (!this.repo) return
    this.diagnostics.taskCount = this.repo.listTasks().length
    this.diagnostics.runCount = this.repo.listRuns().length
    this.diagnostics.activeRunCount = this.repo.listActiveRuns().length
  }

  /** Release the domain handle. User data is never deleted. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    try {
      await this.ready.catch(() => undefined)
      if (this.repo && this.instanceRecorded) {
        await this.repo.saveEngineInstance({ instanceId: this.instanceId, startedAt: this.startedAt,
          stoppedAt: this.now(), shutdownType: 'graceful' }).catch(() =>
          this.ctx.logger?.warn?.('[background-task-engine] 未能保存引擎退出记录'))
        this.audit?.record({ name: 'task.engine.instance', instanceId: this.instanceId, to: 'stopped' })
      }
      await this.domain?.close()
    } catch (error) {
      this.ctx.logger?.warn?.(`[background-task-engine] 关闭 StorageDomain 失败：${String(error)}`)
    }
    this.ctx.logger?.info?.('[background-task-engine] disposed (user data preserved)')
  }
}

/** Domain record schemas, re-exported for diagnostics and tests. */
export const domainSchemas = {
  tasks: taskRecordSchema,
  runs: runRecordSchema,
  steps: runStepRecordSchema,
  meta: globalStateSchema,
}
