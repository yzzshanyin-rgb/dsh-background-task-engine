import { invalidProtection } from '../domain/records.js'
import { compareTimes, parseInstant } from '../utils/occurrence.js'
/**
 * Storage access for tasks, runs, steps and the three 1.2.0 indexes.
 *
 * Ownership is enforced here rather than in the services so a forgotten check
 * cannot leak another session's rows: every `requireOwned*` helper answers
 * `TASK_NOT_FOUND` / `TASK_RUN_NOT_FOUND` for a row that exists but belongs to
 * someone else, which is also what stops the tools from being an existence
 * oracle.
 */

import { isDeepStrictEqual } from 'node:util';
import { TaskEngineError, invalidArguments } from '../errors.js';
import {
  TABLES,
  MAX_RETIRED_SCHEDULE_IDS,
  appendRetiredScheduleId,
  activeRunRecordSchema,
  boardRunRequestSchema,
  engineInstanceSchema,
  type EngineInstanceRecord,
  idempotencyKeyOf,
  idempotencyRecordSchema,
  runIndexKey,
  runIndexRecordSchema,
  runRecordSchema,
  runStepRecordSchema,
  scheduleOpRecordSchema,
  stepKey,
  taskRecordSchema,
  type ActiveRunRecord,
  type BoardRunRequest,
  type GlobalState,
  type IdempotencyRecord,
  type RunIndexRecord,
  type RunRecord,
  type RunStepRecord,
  type ScheduleOpRecord,
  scheduleTestSchema,
  type ScheduleTest,
  type TaskRecord,
} from '../domain/records.js';
import { runTransitionProblem, stepTransitionProblem } from '../domain/state.js';
import type { DomainLike, KvTableLike } from '../host.js';

const META_KEY = 'global';

export interface MutateOptions {
  now: () => Date;
}

export class Repository {
  readonly tasks: KvTableLike<TaskRecord>;
  readonly runs: KvTableLike<RunRecord>;
  readonly steps: KvTableLike<RunStepRecord>;
  readonly idempotency: KvTableLike<IdempotencyRecord>;
  readonly activeRuns: KvTableLike<ActiveRunRecord>;
  readonly runIndex: KvTableLike<RunIndexRecord>;
  private readonly instances: KvTableLike<EngineInstanceRecord>;
  private readonly boardRuns: KvTableLike<BoardRunRequest>;
  readonly scheduleTests: KvTableLike<ScheduleTest>;
  readonly scheduleOps: KvTableLike<ScheduleOpRecord>;
  readonly meta: KvTableLike<GlobalState>;

  constructor(
    readonly domain: DomainLike,
    private readonly now: () => Date,
  ) {
    this.tasks = domain.table<TaskRecord>(TABLES.tasks);
    this.runs = domain.table<RunRecord>(TABLES.runs);
    this.steps = domain.table<RunStepRecord>(TABLES.steps);
    this.idempotency = domain.table<IdempotencyRecord>(TABLES.idempotency);
    this.activeRuns = domain.table<ActiveRunRecord>(TABLES.activeRuns);
    this.runIndex = domain.table<RunIndexRecord>(TABLES.runIndex);
    this.instances = domain.table<EngineInstanceRecord>(TABLES.engineInstances);
    this.boardRuns = domain.table<BoardRunRequest>(TABLES.boardRuns);
    this.scheduleTests = domain.table<ScheduleTest>(TABLES.scheduleTests);
    this.scheduleOps = domain.table<ScheduleOpRecord>(TABLES.scheduleOps);
    this.meta = domain.table<GlobalState>(TABLES.meta);
  }

  async saveEngineInstance(record: EngineInstanceRecord): Promise<void> {
    const parsed = engineInstanceSchema.parse(record);
    await this.write(async () => {
      if (this.instances.get(parsed.instanceId)) await this.instances.update(parsed.instanceId, () => parsed);
      else await this.instances.put(parsed.instanceId, parsed);
    }, 'TASK_STORAGE_ERROR');
  }

  async pruneEngineInstances(retentionDays: number, keep: string, limit = 200): Promise<void> {
    const cutoff = this.now().getTime() - retentionDays * 86_400_000;
    const referenced = new Set(this.listRuns().map(run => run.engineInstanceId));
    let deleted = 0;
    for (const [key, row] of this.instances.entries()) {
      if (deleted >= limit) break;
      if (key !== keep && !referenced.has(key) && Date.parse(row.stoppedAt ?? row.startedAt) < cutoff) {
        await this.write(async () => { await this.instances.delete(key); }, 'TASK_STORAGE_ERROR');
        deleted += 1;
      }
    }
  }

  getBoardRunRequest(sessionId: string, requestId: string): BoardRunRequest | undefined {
    return this.boardRuns.get(JSON.stringify([sessionId, requestId]));
  }

  findBoardDispatchAttempt(sessionId: string, requestId: string): BoardRunRequest | undefined {
    for (const [, row] of this.boardRuns.entries()) {
      if (row.ownerSessionId === sessionId && row.dispatchAttempts.includes(requestId)) return row;
    }
    return undefined;
  }

  async pruneBoardRunRequests(retentionDays: number): Promise<void> {
    const cutoff = this.now().getTime() - retentionDays * 86_400_000;
    for (const [key, row] of this.boardRuns.entries()) {
      if (Date.parse(row.updatedAt) < cutoff && (!row.runId || !this.getRun(row.runId))) {
        await this.write(async () => { await this.boardRuns.delete(key); }, 'TASK_STORAGE_ERROR');
      }
    }
  }

  async saveBoardRunRequest(row: BoardRunRequest): Promise<void> {
    const parsed = boardRunRequestSchema.parse(row);
    const key = JSON.stringify([row.ownerSessionId, row.requestId]);
    await this.write(async () => {
      if (this.boardRuns.get(key) === undefined) await this.boardRuns.put(key, parsed);
      else await this.boardRuns.update(key, () => parsed);
    }, 'TASK_STORAGE_ERROR');
  }

  scheduleTestRows(taskId: string, scheduleId: string): ScheduleTest[] {
    return [...this.scheduleTests.entries()]
      .map(([, test]) => test)
      .filter(test => test.taskId === taskId && test.scheduleId === scheduleId)
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt) || b.testId.localeCompare(a.testId));
  }

  async saveScheduleTest(test: ScheduleTest): Promise<void> {
    const record = scheduleTestSchema.parse(test);
    await this.write(async () => {
      if (this.scheduleTests.get(record.testId) === undefined) await this.scheduleTests.put(record.testId, record);
      else await this.scheduleTests.update(record.testId, () => record);
    }, 'TASK_STORAGE_ERROR');
  }

  async recoverScheduleTests(retentionDays: number): Promise<void> {
    const cutoff = this.now().getTime() - retentionDays * 86_400_000;
    for (const [key, test] of this.scheduleTests.entries()) {
      if (Date.parse(test.requestedAt) < cutoff) {
        await this.write(async () => { await this.scheduleTests.delete(key); }, 'TASK_STORAGE_ERROR');
      } else if (test.requestStatus === 'requesting' && !test.reusesTestId) {
        await this.saveScheduleTest({ ...test, requestStatus: 'uncertain' });
      }
    }
  }

  getDomain(): DomainLike {
    return this.domain;
  }

  // -------------------------------------------------------------------------
  // Tasks
  // -------------------------------------------------------------------------

  getTask(taskId: string): TaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  requireTask(taskId: string): TaskRecord {
    const task = this.tasks.get(taskId);
    if (task === undefined) {
      throw new TaskEngineError('TASK_NOT_FOUND', `任务 ${taskId} 不存在。`);
    }
    return task;
  }

  requireOwnedTask(taskId: string, sessionId: string): TaskRecord {
    const task = this.tasks.get(taskId);
    if (task === undefined || task.ownerSessionId !== sessionId) {
      throw new TaskEngineError('TASK_NOT_FOUND', `任务 ${taskId} 不存在，或不属于当前会话。`);
    }
    return task;
  }

  listTasks(): TaskRecord[] {
    return [...this.tasks.entries()].map(([, task]) => task);
  }

  listTasksByOwner(sessionId: string): TaskRecord[] {
    return this.listTasks().filter((task) => task.ownerSessionId === sessionId);
  }

  countUnarchivedTasks(sessionId: string): number {
    return this.listTasksByOwner(sessionId).filter((task) => task.status !== 'archived').length;
  }

  async insertTask(task: TaskRecord): Promise<TaskRecord> {
    const parsed = taskRecordSchema.parse(task);
    if (this.tasks.get(parsed.taskId) !== undefined) {
      throw new TaskEngineError('TASK_ALREADY_RUNNING', `任务 ${parsed.taskId} 已存在。`);
    }
    await this.write(() => this.tasks.put(parsed.taskId, parsed), 'TASK_STORAGE_ERROR');
    return parsed;
  }

  /**
   * Optimistic mutate.
   *
   * The revision comparison happens inside the table mutator, which the host
   * runs in the key's serialized slot: two writers cannot both observe
   * revision N and both succeed.
   */
  async mutateTask(
    taskId: string,
    expectedRevision: number | undefined,
    mutate: (current: TaskRecord) => TaskRecord,
    maintenance = false,
  ): Promise<TaskRecord> {
    const table = this.tasks;
    const apply = (current: TaskRecord): TaskRecord => {
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw new TaskEngineError(
          'TASK_REVISION_CONFLICT',
          `任务 ${taskId} 的 revision 已由 ${expectedRevision} 变为 ${current.revision}，请重新读取后再试。`,
        );
      }
      const next = taskRecordSchema.parse({ ...mutate(current), updatedAt: maintenance ? current.updatedAt : this.now().toISOString() });
      const old = current.scheduleRef, ref = next.scheduleRef;
      if (old && ref) {
        if (old.scheduleId !== ref.scheduleId) throw new TaskEngineError('TASK_REVISION_CONFLICT','规则已更换，请刷新。');
        for (const field of ['replayFloorAt','acceptOccurrencesFrom'] as const) {
          const prev = old[field], proposed = ref[field];
          if ((prev !== undefined && !parseInstant(prev)) || (proposed !== undefined && !parseInstant(proposed))) {
            throw new TaskEngineError('TASK_STORAGE_ERROR','规则时间保护记录异常，请核对。',{retryable:false});
          }
          if (prev && (!proposed || compareTimes(prev,proposed)>0)) ref[field]=prev;
        }
      }
      if (next.revision < current.revision) {
        throw new TaskEngineError('TASK_REVISION_CONFLICT', 'revision 不能回退。');
      }
      return next;
    };
    return this.updateOrReject(taskId, apply, 'task');
  }

  // -------------------------------------------------------------------------
  // Runs
  // -------------------------------------------------------------------------

  async protectSchedule(taskId: string, scheduleId: string, cutoff: string) {
    const ref = this.requireTask(taskId).scheduleRef;
    if (!parseInstant(cutoff) || invalidProtection(ref)) {
      throw new TaskEngineError('TASK_STORAGE_ERROR', '规则保护时间异常，请核对原记录。', { retryable: false });
    }
    if (ref?.scheduleId === scheduleId && ref.replayFloorAt && compareTimes(ref.replayFloorAt,cutoff)>=0) return;
    await this.mutateTask(taskId,undefined,current=>{
      if (current.scheduleRef?.scheduleId !== scheduleId) throw new TaskEngineError('TASK_REVISION_CONFLICT','定时规则已变更。');
      return {...current,scheduleRef:{...current.scheduleRef,replayFloorAt:cutoff}};
    },true);
  }

  getRun(runId: string): RunRecord | undefined {
    return this.runs.get(runId);
  }

  requireRun(runId: string): RunRecord {
    const run = this.runs.get(runId);
    if (run === undefined) {
      throw new TaskEngineError('TASK_RUN_NOT_FOUND', `运行 ${runId} 不存在。`);
    }
    return run;
  }

  /**
   * A run belongs to the session that owns its task. Cross-session access is
   * indistinguishable from absence, by design.
   */
  requireOwnedRun(runId: string, sessionId: string): RunRecord {
    const run = this.runs.get(runId);
    if (run === undefined || run.taskOwnerSessionId !== sessionId) {
      throw new TaskEngineError('TASK_RUN_NOT_FOUND', `运行 ${runId} 不存在，或不属于当前会话。`);
    }
    return run;
  }

  listRuns(): RunRecord[] {
    return [...this.runs.entries()].map(([, run]) => run);
  }

  listRunsByTask(taskId: string): RunRecord[] {
    const runs: RunRecord[] = [];
    for (const [, run] of this.runs.entries()) if (run.taskId === taskId) runs.push(run);
    return runs;
  }

  /**
   * Runs owned by one session.
   *
   * The run table is the authority for ownership (`taskOwnerSessionId`), so this
   * stays correct even if a task row is archived or removed later.
   */
  listRunsByOwner(ownerSessionId: string): RunRecord[] {
    const runs: RunRecord[] = [];
    for (const [, run] of this.runs.entries()) if (run.taskOwnerSessionId === ownerSessionId) runs.push(run);
    return runs;
  }

  listActiveRuns(): ActiveRunRecord[] {
    return [...this.activeRuns.entries()].map(([, row]) => row);
  }

  /** Runs that hold a concurrency slot, for one owner. O(active), not O(all). */
  listActiveRunsByOwner(ownerSessionId: string): ActiveRunRecord[] {
    return [...this.activeRuns.entries()]
      .map(([, row]) => row)
      .filter((row) => row.ownerSessionId === ownerSessionId);
  }

  listActiveRunsByTask(taskId: string): ActiveRunRecord[] {
    return [...this.activeRuns.entries()].map(([, row]) => row).filter((row) => row.taskId === taskId);
  }

  async insertRun(run: RunRecord): Promise<void> {
    const parsed = runRecordSchema.parse(run);
    if (this.runs.get(parsed.runId) !== undefined) {
      throw new TaskEngineError('TASK_ALREADY_RUNNING', `运行 ${parsed.runId} 已存在。`);
    }
    await this.write(() => this.runs.put(parsed.runId, parsed), 'TASK_STORAGE_ERROR');
  }

  async acknowledgeRunAttention(run: RunRecord, reason: 'failed' | 'interrupted'): Promise<void> {
    await this.write(async () => {
      await this.runs.update(run.runId, current => runRecordSchema.parse({
        ...current, attentionAcknowledged: { reason, acknowledgedAt: this.now().toISOString() },
      }));
    }, 'TASK_STORAGE_ERROR');
  }

  /** Preserve the receipt without changing the source's execution history or liveness. */
  async checkpointRecovery(sourceId: string, runId: string, claimed: boolean): Promise<void> {
    await this.write(async () => {
      await this.runs.update(sourceId, current => current.recoveryCheckpoint?.claimed ? current
        : runRecordSchema.parse({ ...current, recoveryCheckpoint: { runId, claimed } }));
    }, 'TASK_STORAGE_ERROR');
  }

  async mutateRun(runId: string, mutate: (current: RunRecord) => RunRecord): Promise<RunRecord> {
    return this.updateOrReject(
      runId,
      (current) => {
        const draft = mutate(current);
        if (draft.status !== current.status) {
          const problem = runTransitionProblem(current.status, draft.status);
          if (problem !== undefined) {
            if (problem.kind === 'already-finished') {
              throw new TaskEngineError('TASK_RUN_ALREADY_FINISHED', `运行 ${runId} 已结束（${current.status}），不能再次变更。`);
            }
            if (problem.kind === 'same-status') {
              throw new TaskEngineError('TASK_ALREADY_RUNNING', `运行 ${runId} 已经是 ${current.status}。`);
            }
            throw new TaskEngineError(
              'TASK_STEP_ORDER_INVALID',
              `运行状态不能从 ${problem.from} 变为 ${problem.to}。`,
            );
          }
        }
        return runRecordSchema.parse({ ...draft, updatedAt: this.now().toISOString(), livenessVersion: (current.livenessVersion ?? 0) + 1 });
      },
      'run',
    );
  }

  // -------------------------------------------------------------------------
  // Steps
  // -------------------------------------------------------------------------

  getStep(runId: string, stepId: string): RunStepRecord | undefined {
    return this.steps.get(stepKey(runId, stepId));
  }

  countStepsForRuns(runIds: ReadonlySet<string>): number {
    let count = 0;
    for (const [, step] of this.steps.entries()) if (runIds.has(step.runId)) count += 1;
    return count;
  }

  listSteps(runId: string): RunStepRecord[] {
    const run = this.getRun(runId);
    if (run?.templateSnapshot?.steps) {
      return run.templateSnapshot.steps.flatMap(definition => {
        const step = this.getStep(runId, definition.stepId);
        return step?.runId === runId && step.taskId === run.taskId && step.stepId === definition.stepId ? [step] : [];
      }).sort((a, b) => a.order - b.order);
    }
    // Orphaned creation records have no snapshot yet and are checked by prefix.
    const prefix = `${runId}/`;
    const rows: RunStepRecord[] = [];
    for (const [key, step] of this.steps.entries()) {
      if (key.startsWith(prefix)) rows.push(step);
    }
    return rows.sort((a, b) => a.order - b.order);
  }

  async putStep(step: RunStepRecord): Promise<void> {
    const parsed = runStepRecordSchema.parse(step);
    await this.write(() => this.steps.put(stepKey(parsed.runId, parsed.stepId), parsed), 'TASK_STORAGE_ERROR');
  }

  async putSteps(steps: RunStepRecord[]): Promise<void> {
    for (const step of steps) await this.putStep(step);
  }

  /**
   * Step mutate with the transition checked inside the mutator.
   *
   * A concurrent report for the same step therefore fails on the stored row,
   * not on a snapshot read before the write — which is what stops a second
   * `completed` from overwriting the first one's summary.
   */
  async mutateStep(
    runId: string,
    stepId: string,
    mutate: (current: RunStepRecord) => RunStepRecord,
  ): Promise<RunStepRecord> {
    const key = stepKey(runId, stepId);
    return this.updateOrReject(
      key,
      (current) => {
        const draft = mutate(current);
        if (draft.status !== current.status) {
          const problem = stepTransitionProblem(current.status, draft.status);
          if (problem !== undefined) {
            if (problem.kind === 'same-status') {
              throw new TaskEngineError('TASK_STEP_ORDER_INVALID', `步骤 ${stepId} 已经是 ${current.status}。`);
            }
            if (problem.kind === 'illegal') {
              throw new TaskEngineError(
                'TASK_STEP_ORDER_INVALID',
                `步骤 ${stepId} 不能从 ${problem.from} 变为 ${problem.to}。`,
              );
            }
            throw new TaskEngineError('TASK_STEP_ORDER_INVALID', `步骤 ${stepId} 当前状态不允许修改。`);
          }
        }
        return runStepRecordSchema.parse({ ...draft, updatedAt: this.now().toISOString() });
      },
      'step',
      `${runId}/${stepId}`,
    );
  }

  stepKeysByRun(runIds: ReadonlySet<string>): Map<string, string[]> {
    const matches = new Map<string, string[]>();
    for (const [key] of this.steps.entries()) {
      const runId = key.slice(0, key.indexOf('/'));
      if (!runIds.has(runId)) continue;
      const keys = matches.get(runId);
      if (keys) keys.push(key);
      else matches.set(runId, [key]);
    }
    return matches;
  }

  async deleteSteps(runId: string, keys = this.stepKeysByRun(new Set([runId])).get(runId) ?? []): Promise<number> {
    if (keys.length === 0) return 0;
    await this.steps.deleteMany(keys);
    return keys.length;
  }

  // -------------------------------------------------------------------------
  // Idempotency
  // -------------------------------------------------------------------------

  getIdempotency(taskId: string, key: string): IdempotencyRecord | undefined {
    return this.idempotency.get(idempotencyKeyOf(taskId, key));
  }

  /**
   * Take the reservation for a key.
   *
   * Returns the row that already held it, or `undefined` after storing ours.
   * The caller holds the per-task lock, so "check then put" is not racy inside
   * one engine; the stored row is what makes it survive a restart.
   */
  async reserveIdempotency(input: {
    taskId: string;
    key: string;
    ownerSessionId: string;
    at: string;
    runId?: string;
  }): Promise<IdempotencyRecord | undefined> {
    const storageKey = idempotencyKeyOf(input.taskId, input.key);
    const existing = this.idempotency.get(storageKey);
    if (existing !== undefined) return existing;
    const row = idempotencyRecordSchema.parse({
      taskId: input.taskId,
      idempotencyKey: input.key,
      ownerSessionId: input.ownerSessionId,
      state: 'reserved',
      runId: input.runId,
      createdAt: input.at,
      updatedAt: input.at,
    });
    await this.write(() => this.idempotency.put(storageKey, row), 'TASK_STORAGE_ERROR');
    return undefined;
  }

  async commitIdempotency(taskId: string, key: string, runId: string): Promise<void> {
    const storageKey = idempotencyKeyOf(taskId, key);
    await this.idempotency.update(storageKey, (current) => idempotencyRecordSchema.parse({
      ...current,
      state: 'committed',
      runId,
      updatedAt: this.now().toISOString(),
    }));
  }

  async releaseIdempotency(taskId: string, key: string): Promise<void> {
    await this.idempotency.delete(idempotencyKeyOf(taskId, key));
  }

  // -------------------------------------------------------------------------
  // Active-run index
  // -------------------------------------------------------------------------

  async addActiveRun(run: RunRecord): Promise<void> {
    const row = activeRunRecordSchema.parse({
      runId: run.runId,
      taskId: run.taskId,
      ownerSessionId: run.taskOwnerSessionId,
      sessionId: run.sessionId,
      startedAt: run.startedAt,
      leaseExpiresAt: run.leaseExpiresAt,
    });
    const existing = this.activeRuns.get(run.runId);
    if (existing === undefined) await this.activeRuns.put(run.runId, row);
    else if (!isDeepStrictEqual(activeRunRecordSchema.parse(existing), row)) await this.activeRuns.update(run.runId, () => row);
  }

  async removeActiveRun(runId: string): Promise<void> {
    if (this.activeRuns.get(runId) !== undefined) await this.activeRuns.delete(runId);
  }

  async refreshActiveRunLease(runId: string, leaseExpiresAt: string | undefined): Promise<void> {
    if (this.activeRuns.get(runId) === undefined) return;
    await this.activeRuns.update(runId, (current) => activeRunRecordSchema.parse({ ...current, leaseExpiresAt }));
  }

  // -------------------------------------------------------------------------
  // Per-task run index (history pagination)
  // -------------------------------------------------------------------------

  async putRunIndex(run: RunRecord): Promise<void> {
    const key = runIndexKey(run.taskId, run.startedAt, run.runId);
    const row = runIndexRecordSchema.parse({
      runId: run.runId,
      taskId: run.taskId,
      ownerSessionId: run.taskOwnerSessionId,
      status: run.status,
      startedAt: run.startedAt,
    });
    const existing = this.runIndex.get(key);
    if (existing === undefined) await this.runIndex.put(key, row);
    else if (!isDeepStrictEqual(existing, row)) await this.runIndex.update(key, () => row);
  }

  async deleteRunIndex(run: RunRecord): Promise<void> {
    const key = runIndexKey(run.taskId, run.startedAt, run.runId);
    if (this.runIndex.get(key) !== undefined) await this.runIndex.delete(key);
  }

  /**
   * History page, newest first, from the per-task index.
   *
   * The host exposes iteration only. Filter by task prefix and select the
   * requested window in memory. The persisted run is the status authority.
   */
  listRunIndexByTask(
    taskId: string,
    options: { status?: string; before?: { startedAt: string; runId: string }; limit: number },
  ): { rows: RunIndexRecord[]; hasMore: boolean; total: number } {
    const prefix = `${taskId}/`;
    const before = options.before;
    const candidates: RunIndexRecord[] = [];
    let total = 0;
    for (const [key, row] of this.runIndex.entries()) {
      if (!key.startsWith(prefix)) continue;
      const run = this.runs.get(row.runId);
      if (!run || (options.status !== undefined && run.status !== options.status)) continue;
      total += 1;
      if (before !== undefined && !(row.startedAt < before.startedAt
        || (row.startedAt === before.startedAt && row.runId < before.runId))) continue;
      candidates.push(row);
    }
    candidates.sort((a, b) => (a.startedAt === b.startedAt
      ? (a.runId < b.runId ? 1 : -1)
      : (a.startedAt < b.startedAt ? 1 : -1)));
    return { rows: candidates.slice(0, options.limit), hasMore: candidates.length > options.limit, total };
  }

  // -------------------------------------------------------------------------
  // Schedule journal
  // -------------------------------------------------------------------------

  getScheduleOp(operationId: string): ScheduleOpRecord | undefined {
    return this.scheduleOps.get(operationId);
  }

  async putScheduleOp(op: ScheduleOpRecord): Promise<void> {
    const parsed = scheduleOpRecordSchema.parse(op);
    if (this.scheduleOps.get(parsed.operationId) === undefined) await this.scheduleOps.put(parsed.operationId, parsed);
    else await this.scheduleOps.update(parsed.operationId, () => parsed);
  }

  listScheduleOps(taskId?: string): ScheduleOpRecord[] {
    const rows = [...this.scheduleOps.entries()].map(([, row]) => row);
    return taskId === undefined ? rows : rows.filter((row) => row.taskId === taskId);
  }

  retiredIdsAfterDelete(task: TaskRecord, scheduleId: string): string[] {
    const prior = task.retiredScheduleIds ?? [];
    if (prior.length < MAX_RETIRED_SCHEDULE_IDS) return appendRetiredScheduleId(prior, scheduleId);
    // Never evict the only proof of an earlier deletion. The journal retains
    // successful deletes that are outside the task's bounded recent list.
    const proven = new Set(this.listScheduleOps(task.taskId)
      .filter(op => op.ownerSessionId === task.ownerSessionId && op.action === 'delete' && op.status === 'succeeded')
      .map(op => op.scheduleId));
    const next = appendRetiredScheduleId(prior, scheduleId);
    const retained = new Set(next);
    return prior.every(id => retained.has(id) || proven.has(id)) ? next : prior;
  }

  async pruneScheduleOps(retentionDays: number, limit = 200): Promise<void> {
    const cutoff = this.now().getTime() - retentionDays * 86_400_000;
    const rows = this.listScheduleOps();
    const oldestUnresolved = new Map<string, string>();
    for (const op of rows) {
      if (op.status === 'succeeded' || (op.status === 'failed' && op.reconciledAt)) continue;
      const oldest = oldestUnresolved.get(op.taskId);
      if (oldest === undefined || op.createdAt < oldest) oldestUnresolved.set(op.taskId, op.createdAt);
    }
    let deleted = 0;
    for (const op of rows) {
      if (deleted >= limit) break;
      // Old versions did not write a task-scoped retired ID. Keep that proven
      // delete until there is durable evidence elsewhere (or the task is archived).
      if (op.action === 'delete' && op.status === 'succeeded' && op.scheduleId !== undefined) {
        const task = this.tasks.get(op.taskId);
        if (task && task.status !== 'archived' && !task.retiredScheduleIds?.includes(op.scheduleId)) continue;
      }
      const unresolvedAt = oldestUnresolved.get(op.taskId);
      if ((op.status === 'succeeded' || op.status === 'failed') && op.reconciledAt
        && Date.parse(op.reconciledAt) < cutoff && (unresolvedAt === undefined || op.createdAt < unresolvedAt)) {
        await this.write(async () => { await this.scheduleOps.delete(op.operationId); }, 'TASK_STORAGE_ERROR');
        deleted += 1;
      }
    }
  }

  listUnsettledScheduleOps(): ScheduleOpRecord[] {
    return this.listScheduleOps().filter(row => row.status !== 'succeeded' && row.reconciledAt === undefined);
  }

  // -------------------------------------------------------------------------
  // Meta
  // -------------------------------------------------------------------------

  readMetaState(): GlobalState | undefined {
    return this.meta.get(META_KEY);
  }

  async writeMetaState(state: GlobalState): Promise<void> {
    if (this.meta.get(META_KEY) === undefined) await this.meta.put(META_KEY, state);
    else await this.meta.update(META_KEY, () => state);
  }

  // -------------------------------------------------------------------------
  // Deletion
  // -------------------------------------------------------------------------

  async deleteRunCascade(run: RunRecord, stepKeys?: string[]): Promise<{ stepsDeleted: number; runDeleted: boolean }> {
    const stepsDeleted = await this.deleteSteps(run.runId, stepKeys);
    await this.deleteRunIndex(run);
    await this.removeActiveRun(run.runId);
    // Keep the terminal row and pruning checkpoint until all derived data is gone.
    // Remove proven legacy manual reservations before their identifying row
    // disappears. Orphaned schedule-prefixed keys cannot be safely classified.
    const legacyManual = run.triggerType === 'manual' && run.idempotencyKey?.startsWith('schedule:')
    if ((run.pruneCutoff || legacyManual) && run.idempotencyKey && this.getIdempotency(run.taskId,run.idempotencyKey)?.runId === run.runId) {
      await this.releaseIdempotency(run.taskId,run.idempotencyKey);
    }
    const deleted = await this.runs.delete(run.runId);
    return { stepsDeleted, runDeleted: deleted };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async updateOrReject<T>(
    key: string,
    mutate: (current: T) => T,
    kind: 'task' | 'run' | 'step',
    stepLabel?: string,
  ): Promise<T> {
    try {
      return await (this.tableFor(kind) as KvTableLike<T>).update(key, mutate);
    } catch (error) {
      throw this.normaliseWriteError(error, kind, key, stepLabel);
    }
  }

  private tableFor(kind: 'task' | 'run' | 'step'): KvTableLike<unknown> {
    if (kind === 'task') return this.tasks as KvTableLike<unknown>;
    if (kind === 'run') return this.runs as KvTableLike<unknown>;
    return this.steps as KvTableLike<unknown>;
  }

  private normaliseWriteError(error: unknown, kind: 'task' | 'run' | 'step', key: string, stepLabel?: string): unknown {
    if (error instanceof TaskEngineError) return error;
    const message = error instanceof Error ? error.message : String(error);
    if (/missing-key/.test(message)) {
      if (kind === 'task') return new TaskEngineError('TASK_NOT_FOUND', `任务 ${key} 不存在。`);
      if (kind === 'run') return new TaskEngineError('TASK_RUN_NOT_FOUND', `运行 ${key} 不存在。`);
      return new TaskEngineError('TASK_RUN_NOT_FOUND', `步骤 ${stepLabel ?? key} 不存在。`);
    }
    return new TaskEngineError('TASK_STORAGE_ERROR', `写入失败：${message}`);
  }

  private async write(operation: () => Promise<void>, code: 'TASK_STORAGE_ERROR'): Promise<void> {
    try {
      await operation();
    } catch (error) {
      if (error instanceof TaskEngineError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new TaskEngineError(code, `写入失败：${message}`);
    }
  }
}

export { invalidArguments };
