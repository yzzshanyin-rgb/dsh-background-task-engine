import { occurrenceIdentity, sameCanonicalOccurrence, compareTimes, parseInstant, looksLikeTime } from '../utils/occurrence.js';
import { inspectOccurrences, identity, original, validPrune } from '../storage/occurrences.js';
/**
 * Run lifecycle: creation, heartbeats, step reports, finishing, recovery.
 *
 * Two rules shape this file.
 *
 * 1. A run is created inside one serialized critical section: the idempotency
 *    lookup, the concurrency count, the reservation and the insert are one
 *    sequence, and the reservation survives a crash. A bare "check then write"
 *    is exactly the race the PRD calls out.
 * 2. A run's cached progress is never the source of truth. Every mutation
 *    recomputes it from the step rows, and a read that finds drift repairs it,
 *    so a step write that outlived a failed summary write heals on the next
 *    touch instead of leaving a run that can never finish.
 */
import { createHash, randomBytes } from 'node:crypto';
import { TaskEngineError } from '../errors.js';
import { invalidProtection, FINISH_STATUSES, DEFAULT_RETRY_POLICY, idempotencyKeyOf, runIndexKey, runArtifactsSchema, taskRecordSchema } from '../domain/records.js';
import { resolveRuntimeInputs } from './task-service.js';
import { ACTIVE_RUN_STATUSES, RESUMABLE_RUN_STATUSES, failedSteps, firstPendingStep, isTerminalRun, isClaimExpired, occupiesSlot, orderedSteps, requiredProgress, runHealth, runTimeoutBase, runTransitionProblem, startBlockers, stepTransitionProblem, inspectSnapshotSteps, } from '../domain/state.js';
import { parseTriggerMessage } from '../prompt/guidance.js';
import { newRunId } from '../utils/id.js';
import { KeyedMutex } from '../utils/mutex.js';
import { daysAgoIso, isOlderThanMinutes, toMillis } from '../utils/time.js';
import { truncateText } from '../utils/text.js';
import { clampLimit, compareDesc, decodeCursor, encodeCursor, paginate } from '../utils/page.js';
export const HISTORY_DEFAULT_LIMIT = 20;
export const HISTORY_MAX_LIMIT = 50;
const BOARD_RECOVERY_KEY = 'board-resume:';
const BOARD_START_KEY = 'board-start:';
export class RunService {
    repo;
    config;
    audit;
    now;
    ownerLock;
    engineInstanceId;
    executorLiveness;
    lock = new KeyedMutex();
    scanCursors = new Map();
    lastScans = new Map();
    occurrences;
    conflictedKeys = new Set();
    constructor(repo, config, audit, now, ownerLock = new KeyedMutex(), engineInstanceId, executorLiveness) {
        this.repo = repo;
        this.config = config;
        this.audit = audit;
        this.now = now;
        this.ownerLock = ownerLock;
        this.engineInstanceId = engineInstanceId;
        this.executorLiveness = executorLiveness;
    }
    // -------------------------------------------------------------------------
    // Creation
    // -------------------------------------------------------------------------
    /**
     * Create (or find) the run for one trigger.
     *
     * The same key always yields the same run: for schedules the key is the
     * schedule id plus its occurrence, for manual calls it is the caller's
     * manualRunId. Repeated delivery of one occurrence therefore returns the
     * existing run as `deduplicated` instead of starting a second execution.
     */
    async start(input) {
        const trigger = parseTriggerMessage(input.triggerPayload, input.taskId, input.scheduleId);
        const taskId = input.taskId ?? trigger.taskId;
        if (taskId === undefined || taskId === '') {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '缺少 taskId，且无法从触发消息中识别任务。');
        }
        if ((input.triggerPayload && /^reminders_json:/m.test(input.triggerPayload.trim()) && !trigger.taskId) ||
            (trigger.taskId && input.taskId && trigger.taskId !== input.taskId) ||
            (trigger.scheduleId && input.scheduleId && trigger.scheduleId !== input.scheduleId) ||
            (trigger.occurrenceKey &&
                input.occurrenceKey &&
                !sameCanonicalOccurrence(trigger.occurrenceKey, input.occurrenceKey)) ||
            ((trigger.scheduleId || input.scheduleId) && input.triggerType === 'manual')) {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '显式触发参数与定时投递原文不一致。');
        }
        const scheduleId = trigger.scheduleId ?? input.scheduleId;
        const occurrenceKey = trigger.occurrenceKey ?? input.occurrenceKey;
        const triggerType = input.triggerType ?? (scheduleId !== undefined ? 'schedule' : 'manual');
        if (triggerType === 'schedule' && (!scheduleId || !occurrenceKey)) {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '定时运行必须提供规则 ID 和本次触发标识。批量消息需指定对应任务。');
        }
        if (triggerType === 'schedule' &&
            occurrenceKey &&
            looksLikeTime(occurrenceKey) &&
            !parseInstant(occurrenceKey)) {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '定时触发时间格式无效，请提供带时区的有效时间。');
        }
        const idempotencyKey = triggerType === 'schedule'
            ? occurrenceIdentity(input.sessionId, taskId, scheduleId, occurrenceKey)
            : input.board
                ? BOARD_START_KEY + input.board.requestId
                : this.idempotencyKeyFor(input);
        if (!input.board &&
            triggerType !== 'schedule' &&
            (idempotencyKey?.startsWith('schedule:') ||
                idempotencyKey?.startsWith(BOARD_RECOVERY_KEY) ||
                idempotencyKey?.startsWith(BOARD_START_KEY))) {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '该幂等键前缀已保留。');
        }
        // Check and reserve capacity across every task owned by this session.
        return this.ownerLock.runExclusive(input.sessionId, async () => {
            this.occurrences ??= inspectOccurrences(this.repo.domain);
            const currentTask = this.repo.requireOwnedTask(taskId, input.sessionId);
            const key = idempotencyKey;
            if (triggerType === 'schedule') {
                const index = this.occurrences;
                const id = index.byKey.get(key);
                const match = id && this.repo.getRun(id);
                if (index.conflicts.has(key) || (id && (!match || identity(match) !== key || index.unsafe.has(id)))) {
                    throw this.scheduleConflict();
                }
                if (match)
                    return {
                        run: { ...match, executionToken: undefined },
                        steps: this.repo.listSteps(match.runId),
                        deduplicated: true,
                    };
                if (index.frozen.has(taskId) || index.frozenRules.has(JSON.stringify([taskId, scheduleId])))
                    throw this.scheduleConflict();
            }
            await this.opportunisticScan(input.sessionId);
            await this.expireQueuedRuns(input.sessionId);
            const existing = await this.findIdempotentRun(currentTask, idempotencyKey);
            if (existing !== undefined) {
                return { run: { ...existing, executionToken: undefined }, steps: this.repo.listSteps(existing.runId), deduplicated: true };
            }
            if (input.board) {
                if (currentTask.revision !== input.board.expectedRevision) {
                    throw new TaskEngineError('TASK_REVISION_CONFLICT', '任务版本已变化，请刷新后重新执行。');
                }
                if (!taskRecordSchema.safeParse(currentTask).success) {
                    throw new TaskEngineError('TASK_INVALID_STEPS', '此任务模板无效，请核对任务步骤。');
                }
            }
            if (triggerType === 'schedule') {
                const ref = currentTask.scheduleRef;
                if (ref && ref.scheduleId !== scheduleId) {
                    throw new TaskEngineError('TASK_PERMISSION_DENIED', '触发规则与任务当前定时关联不一致。');
                }
                // With no local link, an in-flight delete can also be the only evidence
                // left after the host applied it but the final journal write failed.
                const retired = currentTask.retiredScheduleIds?.includes(scheduleId)
                    || (!ref && this.repo.listScheduleOps(currentTask.taskId).some(op => op.ownerSessionId === input.sessionId && op.scheduleId === scheduleId
                        && op.action === 'delete' && op.status !== 'pending' && op.status !== 'failed'));
                if (retired || (ref && ref.state !== 'active')) {
                    throw new TaskEngineError('TASK_PERMISSION_DENIED', '定时规则已停用，不能开始新的运行。');
                }
                if (ref) {
                    const limits = [daysAgoIso(this.config.historyRetentionDays.get(), this.now().getTime()), ref.acceptOccurrencesFrom, ref.replayFloorAt];
                    const reason = !parseInstant(occurrenceKey) ? 'opaque'
                        : limits.some(t => t !== undefined && !parseInstant(t)) ? 'invalid-floor'
                            : limits.some(t => t !== undefined && compareTimes(occurrenceKey, t) < 0) ? 'expired' : null;
                    if (reason) {
                        this.audit.record({ name: 'task.schedule.changed', taskId, sessionId: input.sessionId, source: 'delivery-denied', detail: reason });
                        throw new TaskEngineError('TASK_PERMISSION_DENIED', reason === 'expired'
                            ? '定时投递已过期，如需补做请单独确认手动运行。'
                            : reason === 'opaque' ? '无法核对定时触发时间，请核对原会话。' : '规则保护时间异常，请核对原记录。', { retryable: false });
                    }
                }
            }
            if (currentTask.status === 'archived') {
                throw new TaskEngineError('TASK_PERMISSION_DENIED', `任务 ${currentTask.taskId} 已归档，不能执行。`);
            }
            if (currentTask.status === 'paused') {
                throw new TaskEngineError('TASK_PERMISSION_DENIED', `任务 ${currentTask.taskId} 已暂停，恢复后才能执行。`);
            }
            const deferred = input.board !== undefined || input.defer === true;
            this.assertConcurrency(currentTask.taskId, input.sessionId, deferred);
            const runtimeInputs = resolveRuntimeInputs(currentTask.inputs, input.runtimeInputs, triggerType === 'schedule' ? 'schedule' : 'manual');
            const at = this.nowIso();
            const lease = this.leaseFrom(at);
            const runId = newRunId();
            const steps = this.buildFreshSteps(runId, currentTask.taskId, currentTask.steps, at);
            const progress = requiredProgress(steps);
            const run = {
                runId,
                taskId: currentTask.taskId,
                taskRevision: currentTask.revision,
                taskOwnerSessionId: currentTask.ownerSessionId,
                sessionId: input.sessionId,
                // A manual call starts executing immediately; `defer` keeps it queued so
                // the caller can claim it with task_run_begin (schedule deliveries).
                status: deferred ? 'queued' : 'running',
                triggerType,
                scheduleId,
                occurrenceKey,
                idempotencyKey,
                currentStepId: steps[0]?.stepId,
                progress: progress.percent,
                requiredTotal: progress.total,
                requiredCompleted: progress.done,
                totalSteps: steps.length,
                startedAt: at,
                claimedAt: deferred ? undefined : at,
                ...(deferred ? {} : this.claimIdentity(input.sessionId, currentTask.taskId, runId)),
                ...(runtimeInputs ? { runtimeInputs } : {}),
                boardRequestId: input.board?.requestId,
                updatedAt: at,
                templateSnapshot: {
                    revision: currentTask.revision,
                    title: currentTask.title,
                    steps: currentTask.steps,
                },
                schemaVersion: 2,
                lastHeartbeatAt: deferred ? undefined : at,
                leaseExpiresAt: lease,
                executionToken: deferred ? undefined : this.newExecutionToken(runId, 1),
                requiresExecutionToken: true,
                executionGeneration: 1,
                needsUserConfirmation: false,
            };
            try {
                await this.persistCreation(run, steps);
            }
            catch (error) {
                if (triggerType === 'schedule') {
                    // Never infer a clean rollback from the exception alone. Read failures
                    // and partial or uncertain writes still require startup reconciliation.
                    let empty = false;
                    try {
                        empty = !this.repo.getIdempotency(taskId, key) && !this.repo.getRun(runId)
                            && !this.repo.activeRuns.get(runId) && !this.repo.runIndex.get(runIndexKey(taskId, run.startedAt, runId))
                            && this.repo.listSteps(runId).length === 0;
                    }
                    catch { /* fail closed */ }
                    if (!empty)
                        this.occurrences.conflicts.add(key);
                }
                throw error;
            }
            if (triggerType === 'schedule')
                this.occurrences.byKey.set(key, runId);
            this.audit.record({
                name: 'task.run.started',
                taskId: run.taskId,
                runId: run.runId,
                sessionId: run.sessionId,
                to: run.status,
                source: input.source ?? (triggerType === 'schedule' ? 'schedule' : 'manual'),
            });
            return { run, steps, deduplicated: false };
        });
    }
    async begin(input) {
        return this.ownerLock.runExclusive(input.sessionId, async () => {
            await this.opportunisticScan(input.sessionId);
            await this.expireQueuedRuns(input.sessionId);
            return this.lock.runExclusive(`run:${input.runId}`, async () => {
                const current = this.repo.requireOwnedRun(input.runId, input.sessionId);
                if (input.taskId !== undefined && input.taskId !== current.taskId) {
                    throw new TaskEngineError('TASK_RUN_NOT_FOUND', '该任务下不存在此运行。');
                }
                if (!ACTIVE_RUN_STATUSES.includes(current.status)) {
                    throw new TaskEngineError('TASK_RUN_ALREADY_FINISHED', `运行 ${current.runId} 当前为 ${current.status}，不能开始。`);
                }
                if (current.status === 'running' && current.boardRecoveryPreview !== undefined) {
                    throw new TaskEngineError('TASK_ALREADY_RUNNING', '此恢复运行已由 Agent 认领，请勿重复执行。', { relatedRunId: current.runId });
                }
                if (current.status === 'queued') {
                    const task = this.repo.requireOwnedTask(current.taskId, input.sessionId);
                    // A claim by run ID must respect the same quarantine as a new delivery.
                    if (original(current)) {
                        const index = this.occurrences ??= inspectOccurrences(this.repo.domain);
                        const key = identity(current);
                        if (!key || index.byKey.get(key) !== current.runId || index.unsafe.has(current.runId)
                            || index.conflicts.has(key) || index.frozen.has(task.taskId)
                            || index.frozenRules.has(JSON.stringify([task.taskId, current.scheduleId]))) {
                            throw this.scheduleConflict();
                        }
                    }
                    if (task.status !== 'active') {
                        throw new TaskEngineError('TASK_PERMISSION_DENIED', '任务已暂停或归档，不能认领运行。');
                    }
                    this.assertConcurrency(task.taskId, input.sessionId, false, current.runId);
                }
                else {
                    this.assertToken(current, input.executionToken);
                }
                const at = this.nowIso();
                const steps = this.repo.listSteps(current.runId);
                const next = await this.repo.mutateRun(current.runId, (run) => ({
                    ...run,
                    status: 'running',
                    claimedAt: run.status === 'queued' ? at : run.claimedAt,
                    ...(current.status === 'queued' ? this.claimIdentity(input.sessionId, current.taskId, current.runId) : {}),
                    currentStepId: firstPendingStep(steps)?.stepId ?? run.currentStepId,
                    lastHeartbeatAt: at,
                    leaseExpiresAt: this.leaseFrom(at),
                    executionToken: run.status === 'queued' ? this.newExecutionToken(run.runId, run.executionGeneration ?? 1) : run.executionToken,
                    requiresExecutionToken: run.status === 'queued' ? true : run.requiresExecutionToken,
                    staleDetectedAt: undefined,
                }));
                try {
                    await this.repo.refreshActiveRunLease(next.runId, next.leaseExpiresAt);
                    await this.repo.putRunIndex(next);
                }
                catch (error) {
                    if (current.status !== 'queued')
                        throw error;
                    // The authoritative run now has an executor. Return its token so
                    // a failed index write cannot turn a valid claim into an orphan.
                    this.audit.record({ name: 'task.run.claimed', taskId: next.taskId, runId: next.runId,
                        sessionId: input.sessionId, from: current.status, to: next.status, source: input.source,
                        detail: 'derived-metadata-write-failed' });
                    return { run: next, steps, deduplicated: false };
                }
                if (current.status === 'queued') {
                    this.audit.record({ name: 'task.run.claimed', taskId: next.taskId, runId: next.runId,
                        sessionId: input.sessionId, from: current.status, to: next.status, source: input.source });
                }
                return { run: next, steps, deduplicated: current.status === 'running' };
            });
        });
    }
    // -------------------------------------------------------------------------
    // Heartbeat / lease
    // -------------------------------------------------------------------------
    /**
     * Accept one heartbeat and renew the lease.
     *
     * A heartbeat is evidence about the executor, not about the work: it never
     * changes a step's result and never decides that an external effect did not
     * happen.
     */
    async heartbeat(input) {
        return this.lock.runExclusive(`run:${input.runId}`, async () => {
            const current = this.repo.requireOwnedRun(input.runId, input.sessionId);
            if (isTerminalRun(current.status)) {
                throw new TaskEngineError('TASK_RUN_ALREADY_FINISHED', `运行 ${current.runId} 已结束（${current.status}），不再接受心跳。`);
            }
            const warning = this.tokenWarning(current, input.executionToken);
            this.assertCanReport(current, input.executionToken);
            const at = this.nowIso();
            const next = await this.repo.mutateRun(current.runId, (run) => ({
                ...run,
                lastHeartbeatAt: at,
                livenessEvidence: 'heartbeat',
                leaseExpiresAt: this.leaseFrom(at),
                staleDetectedAt: undefined,
            }));
            await this.repo.refreshActiveRunLease(next.runId, next.leaseExpiresAt);
            return { run: next, leaseExpiresAt: next.leaseExpiresAt, accepted: true, warning };
        });
    }
    // -------------------------------------------------------------------------
    // Step reports
    // -------------------------------------------------------------------------
    async reportStep(input) {
        return this.lock.runExclusive(`run:${input.runId}`, async () => {
            const current = this.repo.requireOwnedRun(input.runId, input.sessionId);
            if (isTerminalRun(current.status)) {
                throw new TaskEngineError('TASK_RUN_ALREADY_FINISHED', `运行 ${current.runId} 已结束（${current.status}），不能再上报步骤。`);
            }
            this.assertCanReport(current, input.executionToken);
            const steps = this.repo.listSteps(current.runId);
            const target = steps.find((step) => step.stepId === input.stepId);
            if (target === undefined) {
                throw new TaskEngineError('TASK_STEP_ORDER_INVALID', `步骤 ${input.stepId} 不在本次运行的模板快照内。`);
            }
            const definition = current.templateSnapshot.steps.find(step => step.stepId === input.stepId);
            if (input.action === 'skipped' && definition?.required) {
                throw new TaskEngineError('TASK_STEP_ORDER_INVALID', '必需步骤不能跳过。无法完成时，请报告 failed 并说明原因。');
            }
            const at = this.nowIso();
            if (input.action === 'started') {
                const blockers = startBlockers(steps, input.stepId);
                if (blockers.length > 0) {
                    throw new TaskEngineError('TASK_STEP_ORDER_INVALID', `步骤 ${input.stepId} 不能开始：前置步骤 ${blockers.map((step) => step.stepId).join('、')} 尚未完成。`);
                }
                if (target.status === 'pending') {
                    if (target.attempt >= 100)
                        throw new TaskEngineError('TASK_STEP_ORDER_INVALID', '步骤已达到 100 次尝试上限，请检查任务后重新发起。');
                    const claimed = await this.repo.mutateStep(current.runId, input.stepId, (step) => ({
                        ...step,
                        status: 'running',
                        startedAt: step.startedAt ?? at,
                        attempt: step.attempt + 1,
                        lastHeartbeatAt: at,
                    }));
                    this.audit.record({
                        name: 'task.step.changed', taskId: current.taskId, runId: current.runId,
                        stepId: input.stepId, from: 'pending', to: claimed.status, sessionId: input.sessionId,
                    });
                }
                else if (target.status !== 'running') {
                    throw new TaskEngineError('TASK_STEP_ORDER_INVALID', `步骤 ${input.stepId} 已是 ${target.status}，不能重新开始。`);
                }
            }
            else {
                const nextStatus = input.action === 'completed' ? 'completed' : input.action === 'failed' ? 'failed' : 'skipped';
                if (target.status === nextStatus) {
                    throw new TaskEngineError('TASK_STEP_ORDER_INVALID', `步骤 ${input.stepId} 已经是 ${nextStatus}，不能重复上报。`);
                }
                const problem = stepTransitionProblem(target.status, nextStatus);
                if (problem !== undefined) {
                    throw new TaskEngineError('TASK_STEP_ORDER_INVALID', `步骤 ${input.stepId} 不能从 ${target.status} 变为 ${nextStatus}；未开始的步骤请先上报 started。`);
                }
                if (input.action === 'failed' && input.error === undefined) {
                    throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '上报 failed 时必须提供 error。');
                }
                const summary = truncateText(input.summary, this.config.maxSummaryChars.get());
                const claimed = await this.repo.mutateStep(current.runId, input.stepId, (step) => ({
                    ...step,
                    status: nextStatus,
                    summary,
                    error: input.error,
                    finishedAt: at,
                    failureCategory: input.action === 'failed' ? (input.failureCategory ?? 'unknown') : undefined,
                }));
                this.audit.record({
                    name: 'task.step.changed', taskId: current.taskId, runId: current.runId,
                    stepId: input.stepId, from: target.status, to: claimed.status, sessionId: input.sessionId,
                });
            }
            const after = this.repo.listSteps(current.runId);
            const run = await this.syncRunSummary(current.runId, after, {
                lastHeartbeatAt: at,
                leaseExpiresAt: this.leaseFrom(at),
                staleDetectedAt: undefined,
            });
            if (current.status !== run.status)
                await this.repo.putRunIndex(run);
            await this.repo.refreshActiveRunLease(run.runId, run.leaseExpiresAt);
            return { run, step: this.repo.getStep(current.runId, input.stepId) ?? target, steps: after };
        });
    }
    // -------------------------------------------------------------------------
    // Finish
    // -------------------------------------------------------------------------
    async finish(input) {
        return this.lock.runExclusive(`run:${input.runId}`, async () => {
            const current = this.repo.requireOwnedRun(input.runId, input.sessionId);
            if (!FINISH_STATUSES.includes(input.status)) {
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '收尾状态仅支持 ' + FINISH_STATUSES.join(' / '), { retryable: false });
            }
            if (isTerminalRun(current.status)) {
                throw new TaskEngineError('TASK_RUN_ALREADY_FINISHED', `运行 ${current.runId} 已结束（${current.status}）。`);
            }
            if (current.status === 'queued')
                this.assertCanReport(current, input.executionToken);
            if (runTransitionProblem(current.status, input.status)) {
                throw new TaskEngineError('TASK_STEP_ORDER_INVALID', `运行无法从 ${current.status} 变为 ${input.status}。`);
            }
            this.assertToken(current, input.executionToken);
            const parsed = runArtifactsSchema.optional().safeParse(input.artifacts);
            if (!parsed.success) {
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '产出引用不合法，或超过单次运行的数量限制。');
            }
            const seen = new Set();
            const artifacts = parsed.data?.filter(({ kind, ref }) => {
                const key = kind + ':' + ref;
                if (seen.has(key))
                    return false;
                seen.add(key);
                return true;
            });
            const steps = this.repo.listSteps(current.runId);
            const snapshot = inspectSnapshotSteps(current.templateSnapshot.steps, steps);
            if (input.status === 'succeeded') {
                const missing = snapshot.missing.filter(step => step.required);
                if (missing.length) {
                    throw new TaskEngineError('TASK_STEP_ORDER_INVALID', `运行快照中的必需步骤缺少记录：${missing.map(step => step.stepId).join('、')}，请先核对存储完整性。`);
                }
                if (snapshot.unsettled.length) {
                    throw new TaskEngineError('TASK_STEP_ORDER_INVALID', `仍有必需步骤未完成：${snapshot.unsettled.map(step => step.stepId).join('、')}，不能标记为 succeeded。`);
                }
            }
            if (input.status === 'failed' && failedSteps(steps).length === 0 && input.error === undefined) {
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '标记 failed 时必须有失败的步骤或提供 error。');
            }
            if (input.status === 'blocked' && (input.summary === undefined || input.summary.trim() === '')) {
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '标记 blocked 时必须说明等待什么。');
            }
            const at = this.nowIso();
            const summary = truncateText(input.summary, this.config.maxSummaryChars.get());
            if (input.status === 'interrupted') {
                const run = await this.interrupt(current, 'unverified', undefined, { ...input, summary, artifacts });
                return { run, steps: this.repo.listSteps(run.runId) };
            }
            const progress = snapshot.progress;
            const needsConfirmation = input.status === 'failed' ? this.requiresConfirmation(steps) : false;
            // A run finished from step reports carries no explicit error, but the
            // failing step's message is the summary a later reader needs. Never let a
            // bare `failed` erase the evidence already recorded on the step.
            const derivedError = input.error ?? failedSteps(steps)[0]?.error;
            const run = await this.repo.mutateRun(current.runId, (row) => ({
                ...row,
                status: input.status,
                progress: progress.percent,
                requiredCompleted: progress.done,
                requiredTotal: progress.total,
                currentStepId: firstPendingStep(steps)?.stepId,
                // blocked waits for a human; only terminal statuses record a finish time
                finishedAt: isTerminalRun(input.status) ? at : row.finishedAt,
                summary: summary ?? row.summary,
                artifacts: artifacts ?? row.artifacts,
                error: input.status === 'succeeded' ? undefined : (derivedError ?? row.error),
                failureCategory: input.status === 'succeeded'
                    ? undefined
                    : input.failureCategory
                        ?? (derivedError === undefined ? row.failureCategory : (failedSteps(steps)[0]?.failureCategory ?? 'unknown')),
                needsUserConfirmation: needsConfirmation,
                lastHeartbeatAt: row.lastHeartbeatAt,
            }));
            await this.repo.removeActiveRun(run.runId);
            await this.repo.putRunIndex(run);
            this.audit.record({
                name: 'task.run.finished', taskId: run.taskId, runId: run.runId,
                from: current.status, to: run.status, sessionId: input.sessionId, detail: input.failureCategory,
            });
            return { run, steps };
        });
    }
    // -------------------------------------------------------------------------
    // Recovery
    // -------------------------------------------------------------------------
    recoverySource(run) {
        if (!run.resumesRunId || run.resumesRunId === run.runId)
            return undefined;
        const source = this.repo.getRun(run.resumesRunId);
        return source?.taskId === run.taskId && source.taskOwnerSessionId === run.taskOwnerSessionId ? source : undefined;
    }
    /** Older executed rows need not have claimedAt or a heartbeat. Only a known
     * unclaimed cancellation/expiry releases a recovery intent for another try. */
    claimedRecovery(run) {
        return run.status !== 'queued' && (Boolean(run.claimedAt || run.lastHeartbeatAt)
            || (run.status !== 'skipped' && run.interruptionReason !== 'claim_expired'));
    }
    attentionPage(sessionId, limit, cursor, runs = this.repo.listRunsByOwner(sessionId)) {
        const now = new Date(this.nowIso());
        const claimed = new Set();
        const waiting = new Map();
        for (const run of runs) {
            const source = this.recoverySource(run);
            if (!source)
                continue;
            if (this.claimedRecovery(run))
                claimed.add(source.runId);
            if (run.status === 'queued' && !this.isQueueExpired(run, now))
                waiting.set(source.runId, run.runId);
        }
        const items = runs.flatMap(run => {
            if (run.recoveryCheckpoint?.claimed || claimed.has(run.runId))
                return [];
            // Expiry of an unclaimed recovery reopens its source, not a second recovery branch.
            if (run.interruptionReason === 'claim_expired' && run.resumesRunId)
                return [];
            const reason = this.attentionReason(run, now);
            if (!reason || run.attentionAcknowledged?.reason === reason)
                return [];
            const priority = reason === 'confirmation' || reason === 'blocked' ? 3
                : reason === 'timeout' || reason === 'suspected_stale' ? 2 : 1;
            const enteredAt = reason === 'timeout'
                ? new Date(runTimeoutBase(run) + this.config.defaultTimeoutMinutes.get() * 60_000).toISOString()
                : reason === 'suspected_stale' ? run.staleDetectedAt ?? run.leaseExpiresAt ?? run.updatedAt
                    : run.finishedAt ?? run.updatedAt;
            return [{
                    runId: run.runId, taskId: run.taskId, title: run.templateSnapshot.title, reason, status: run.status, enteredAt,
                    detail: run.error?.message ?? run.summary ?? null, recoveryRunId: waiting.get(run.runId) ?? null,
                    primaryAction: waiting.has(run.runId) ? 'view-recovery'
                        : reason === 'blocked' || reason === 'confirmation' ? 'review-recovery' : 'view-run',
                    canAcknowledge: reason === 'failed' || reason === 'interrupted',
                    priority,
                }];
        });
        const sortKey = (item) => item.priority + '/' + item.enteredAt;
        items.sort((a, b) => compareDesc(sortKey(a), a.runId, sortKey(b), b.runId));
        const page = paginate(items, { limit, cursor: decodeCursor(cursor), tsOf: sortKey, idOf: item => item.runId });
        return {
            items: page.items.map(({ priority: _priority, ...item }) => item),
            total: items.length, nextCursor: page.nextCursor ?? null,
            hasActiveRuns: runs.some(run => this.isLiveRun(run, now)),
        };
    }
    async acknowledgeAttention(sessionId, taskId, runId, reason) {
        return this.lock.runExclusive(`run:${runId}`, async () => {
            const run = this.repo.requireOwnedRun(runId, sessionId);
            if (run.taskId !== taskId)
                throw new TaskEngineError('TASK_RUN_NOT_FOUND', '该任务下不存在此运行。');
            if (reason !== 'failed' && reason !== 'interrupted') {
                throw new TaskEngineError('TASK_PERMISSION_DENIED', '当前运行需先处理阻塞、执行或风险确认。');
            }
            if (this.attentionReason(run, new Date(this.nowIso())) !== reason) {
                throw new TaskEngineError('TASK_REVISION_CONFLICT', '待处理原因已变化，请刷新。');
            }
            if (run.attentionAcknowledged?.reason !== reason)
                await this.repo.acknowledgeRunAttention(run, reason);
            return { runId, acknowledged: true };
        });
    }
    attentionReason(run, now) {
        if (run.status === 'blocked')
            return 'blocked';
        const health = runHealth(run, now, {
            timeoutMinutes: this.config.defaultTimeoutMinutes.get(),
            staleMinutes: this.config.staleRunAfterMinutes.get(),
        });
        if (health.health === 'timeout' || health.health === 'suspected_stale')
            return health.health;
        if (run.needsUserConfirmation && RESUMABLE_RUN_STATUSES.includes(run.status))
            return 'confirmation';
        return run.status === 'failed' || run.status === 'interrupted' ? run.status : null;
    }
    recoveryPreview(sessionId, runId) {
        const source = this.repo.requireOwnedRun(runId, sessionId);
        if (!RESUMABLE_RUN_STATUSES.includes(source.status) || source.interruptionRepairPending)
            return undefined;
        const task = this.repo.getTask(source.taskId);
        if (task?.ownerSessionId !== sessionId)
            return undefined;
        const plan = this.planRecovery(task, source, this.repo.listSteps(runId));
        const stepView = ({ stepId, title, order, status }) => ({ stepId, title, order, status });
        return {
            canResume: plan.problem === undefined,
            reason: plan.problem?.message ?? null,
            recoveryRunId: plan.successor?.runId ?? null,
            taskRevision: source.taskRevision,
            sourceRunId: source.runId,
            needsConfirmation: plan.needsConfirmation,
            carriedSteps: plan.carried.map(stepView),
            pendingSteps: plan.pending.map(stepView),
            riskyStepIds: plan.risky.map((step) => step.stepId),
            previewVersion: plan.previewVersion,
        };
    }
    planRecovery(task, source, steps, queue = true) {
        const sorted = orderedSteps(steps);
        const isCarried = (step) => step.status === 'completed' || (step.status === 'skipped' && !step.required);
        const carried = sorted.filter(isCarried);
        const pending = sorted.filter(step => !isCarried(step));
        const risky = pending.filter((step) => (step.status === 'failed' || step.status === 'running')
            && (step.failureCategory === 'external_side_effect' || (step.retryPolicy ?? DEFAULT_RETRY_POLICY) !== 'safe_retry'));
        const needsConfirmation = risky.length > 0 || source.needsUserConfirmation === true;
        // The successor row is itself the durable receipt, including for pre-upgrade
        // runs. Bind new previews to attempts so cancel/expiry invalidates old tabs.
        const attempts = this.repo.listRunsByTask(source.taskId).filter(run => run.resumesRunId === source.runId && run.taskOwnerSessionId === source.taskOwnerSessionId);
        const checkpoint = source.recoveryCheckpoint;
        const attemptIds = new Set(attempts.map(run => run.runId));
        if (checkpoint)
            attemptIds.add(checkpoint.runId);
        const now = this.now();
        const successor = attempts.find(run => this.claimedRecovery(run))
            ?? (!checkpoint?.claimed ? attempts.find(run => run.status === 'queued' && !this.isQueueExpired(run, now)) : undefined);
        const previewVersion = createHash('sha256').update(JSON.stringify([
            task.taskId, task.revision, task.status, source.runId, source.status, source.updatedAt,
            source.summary, source.error, source.needsUserConfirmation,
            sorted.map((step) => [step.stepId, step.title, step.order, step.status, step.attempt, step.retryPolicy, step.updatedAt]),
            ...(attemptIds.size ? [[...attemptIds].sort()] : []),
        ])).digest('hex');
        let problem;
        try {
            if (successor || checkpoint?.claimed) {
                throw new TaskEngineError('TASK_REVISION_CONFLICT', successor
                    ? '已有后续恢复运行，请查看该运行，勿重复执行。'
                    : '此运行已恢复，后续运行历史已清理。如需重新执行，请新建运行。', { relatedRunId: successor?.runId ?? checkpoint?.runId });
            }
            if (source.interruptionReason === 'claim_expired' && source.resumesRunId) {
                const original = this.recoverySource(source);
                throw new TaskEngineError('TASK_REVISION_CONFLICT', original
                    ? '此恢复未认领已过期，请返回原运行重新预览。'
                    : '此恢复未认领已过期，原运行历史已清理。如需重新执行，请新建运行。', { relatedRunId: original?.runId });
            }
            if (inspectSnapshotSteps(source.templateSnapshot.steps, sorted).missing.length > 0) {
                throw new TaskEngineError('TASK_STORAGE_ERROR', '旧运行缺少快照步骤，请先核对存储完整性。');
            }
            if (source.interruptionRepairPending)
                throw new TaskEngineError('TASK_STORAGE_ERROR', '中断记录仍待修复，请先执行健康检查。');
            if (ACTIVE_RUN_STATUSES.includes(source.status)) {
                throw new TaskEngineError('TASK_ALREADY_RUNNING', `运行 ${source.runId} 仍在执行，不能同时启动恢复。`);
            }
            if (!RESUMABLE_RUN_STATUSES.includes(source.status)) {
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `运行 ${source.runId} 的状态为 ${source.status}，当前不能恢复。`);
            }
            if (task.status !== 'active') {
                throw new TaskEngineError('TASK_PERMISSION_DENIED', '任务已暂停或归档，不能恢复运行。');
            }
            this.assertConcurrency(task.taskId, task.ownerSessionId, queue);
        }
        catch (error) {
            if (!(error instanceof TaskEngineError))
                throw error;
            problem = error;
        }
        return { carried, pending, risky, needsConfirmation, previewVersion, problem, successor };
    }
    /** Keep the source intact and create a new execution from its snapshot. */
    async resume(input) {
        return this.ownerLock.runExclusive(input.sessionId, async () => {
            await this.expireQueuedRuns(input.sessionId);
            return this.lock.runExclusive(`run:${input.runId}`, async () => {
                let source = this.repo.requireOwnedRun(input.runId, input.sessionId);
                if (input.board && input.board.taskId !== source.taskId) {
                    throw new TaskEngineError('TASK_RUN_NOT_FOUND', '运行不属于指定任务。');
                }
                const task = this.repo.requireOwnedTask(source.taskId, input.sessionId);
                const idempotencyKey = input.board === undefined ? undefined : `${BOARD_RECOVERY_KEY}${source.runId}:${input.board.requestId}`;
                const existing = await this.findIdempotentRun(task, idempotencyKey);
                if (existing !== undefined) {
                    if (existing.boardRecoveryPreview !== input.board?.previewVersion || existing.resumesRunId !== source.runId) {
                        throw new TaskEngineError('TASK_REVISION_CONFLICT', '此请求已用于另一份恢复计划，请重新预览。');
                    }
                    return { run: existing, steps: this.repo.listSteps(existing.runId), deduplicated: true };
                }
                // Retention can checkpoint and remove a successor during the async
                // idempotency repair above. Read both sides of the link without a yield.
                source = this.repo.requireOwnedRun(input.runId, input.sessionId);
                const sourceSteps = this.repo.listSteps(source.runId);
                const plan = this.planRecovery(task, source, sourceSteps, input.board !== undefined);
                // Another tab may submit the identical confirmed plan with a different
                // requestId. Return the original receipt; never mint a second execution.
                if (input.board && plan.successor && plan.successor.boardRecoveryPreview === input.board.previewVersion) {
                    return { run: plan.successor, steps: this.repo.listSteps(plan.successor.runId), deduplicated: true };
                }
                if (plan.problem?.code === 'TASK_REVISION_CONFLICT')
                    throw plan.problem;
                if (input.board && input.board.previewVersion !== plan.previewVersion) {
                    throw new TaskEngineError('TASK_REVISION_CONFLICT', '恢复计划已有变化，请刷新后重新核对。');
                }
                if (plan.problem)
                    throw plan.problem;
                if (plan.needsConfirmation && !input.confirmation?.trim()) {
                    throw new TaskEngineError('TASK_PERMISSION_DENIED', `恢复运行 ${source.runId} 可能重复执行已产生外部副作用的步骤（${plan.risky.map((step) => step.stepId).join('、') || '请核对运行原因'}），请先确认。`);
                }
                const at = this.nowIso();
                const runId = newRunId();
                const generation = (source.executionGeneration ?? 1) + 1;
                const steps = sourceSteps.map((step) => {
                    if (plan.carried.includes(step)) {
                        return {
                            ...step,
                            runId,
                            taskId: task.taskId,
                            carryOverFromRunId: source.runId,
                            updatedAt: at,
                        };
                    }
                    return {
                        runId,
                        stepId: step.stepId,
                        taskId: task.taskId,
                        order: step.order,
                        title: step.title,
                        required: step.required,
                        status: 'pending',
                        attempt: step.attempt,
                        retryPolicy: step.retryPolicy ?? DEFAULT_RETRY_POLICY,
                        updatedAt: at,
                    };
                });
                const progress = requiredProgress(steps);
                const run = {
                    runId,
                    taskId: task.taskId,
                    taskRevision: source.taskRevision,
                    taskOwnerSessionId: task.ownerSessionId,
                    sessionId: input.sessionId,
                    status: input.board === undefined ? 'running' : 'queued',
                    claimedAt: input.board === undefined ? at : undefined,
                    ...(input.board === undefined ? this.claimIdentity(input.sessionId, task.taskId, runId) : {}),
                    idempotencyKey,
                    boardRecoveryPreview: input.board?.previewVersion,
                    triggerType: source.triggerType,
                    scheduleId: source.scheduleId,
                    occurrenceKey: `${source.occurrenceKey ?? source.runId}:resume:${runId}`.slice(0, 256),
                    currentStepId: firstPendingStep(steps)?.stepId,
                    progress: progress.percent,
                    requiredTotal: progress.total,
                    requiredCompleted: progress.done,
                    totalSteps: steps.length,
                    startedAt: at,
                    updatedAt: at,
                    resumesRunId: source.runId,
                    templateSnapshot: source.templateSnapshot,
                    schemaVersion: 2,
                    lastHeartbeatAt: input.board === undefined ? at : undefined,
                    leaseExpiresAt: this.leaseFrom(at),
                    executionToken: input.board === undefined ? this.newExecutionToken(runId, generation) : undefined,
                    requiresExecutionToken: true,
                    executionGeneration: generation,
                    needsUserConfirmation: false,
                    recoveryConfirmation: {
                        sourceRunId: source.runId,
                        failedStepIds: failedSteps(sourceSteps).map((step) => step.stepId),
                        confirmedAt: at,
                        confirmationNote: truncateText(input.note ?? input.confirmation, 2000),
                    },
                };
                await this.persistCreation(run, steps);
                this.audit.record({
                    name: 'task.run.resumed', taskId: run.taskId, runId: run.runId,
                    sessionId: input.sessionId, from: source.runId, to: run.status,
                    detail: plan.needsConfirmation ? 'confirmed' : 'no-confirmation-needed',
                });
                return { run, steps: this.repo.listSteps(runId), deduplicated: false };
            });
        });
    }
    /** Repair derived rows once storage is open and before callers can start runs. */
    async recoverCreations() {
        this.occurrences = inspectOccurrences(this.repo.domain);
        const groups = new Map();
        for (const run of this.repo.listRuns()) {
            if (this.occurrences.unsafe.has(run.runId) || run.pruneCutoff)
                continue;
            await this.repairRunIndexes(run);
            if (!run.idempotencyKey)
                continue;
            const key = idempotencyKeyOf(run.taskId, run.idempotencyKey);
            const group = groups.get(key) ?? [];
            group.push(run);
            groups.set(key, group);
        }
        for (const [key, row] of [...this.repo.idempotency.entries()]) {
            if (row.runId && this.repo.getRun(row.runId)?.pruneCutoff)
                continue;
            if (this.occurrences.unsafeRows.has(key)) {
                groups.delete(key);
                continue;
            }
            if (key !== idempotencyKeyOf(row.taskId, row.idempotencyKey))
                continue;
            await this.recoverIdempotency(row.taskId, row.idempotencyKey, groups.get(key) ?? []);
            groups.delete(key);
        }
        for (const group of groups.values()) {
            const run = group[0];
            await this.recoverIdempotency(run.taskId, run.idempotencyKey, group);
        }
        this.occurrences = inspectOccurrences(this.repo.domain);
        for (const [key] of [...this.repo.activeRuns.entries()]) {
            if (this.repo.getRun(key) === undefined)
                await this.repo.activeRuns.delete(key);
        }
        for (const [key, row] of [...this.repo.runIndex.entries()]) {
            const run = this.repo.getRun(row.runId);
            if (run === undefined || key !== runIndexKey(run.taskId, run.startedAt, run.runId))
                await this.repo.runIndex.delete(key);
        }
    }
    scheduleConflict() {
        return new TaskEngineError('TASK_STORAGE_ERROR', '定时记录存在冲突，请人工核对。', { retryable: false });
    }
    async repairRunIndexes(run) {
        if (occupiesSlot(run.status))
            await this.repo.addActiveRun(run);
        else
            await this.repo.removeActiveRun(run.runId);
        await this.repo.putRunIndex(run);
    }
    async recoverIdempotency(taskId, key, candidates) {
        const existing = this.repo.getIdempotency(taskId, key);
        const owner = this.repo.getTask(taskId)?.ownerSessionId;
        const run = candidates[0];
        if (owner === undefined || candidates.length > 1
            || (run !== undefined && run.taskOwnerSessionId !== owner)
            || (existing !== undefined && (existing.taskId !== taskId || existing.idempotencyKey !== key || existing.ownerSessionId !== owner
                || (existing.runId !== undefined && existing.runId !== run?.runId && this.repo.getRun(existing.runId) !== undefined)
                || (run !== undefined && existing.runId !== undefined && existing.runId !== run.runId)))) {
            this.conflictedKeys.add(idempotencyKeyOf(taskId, key));
            return undefined;
        }
        if (run === undefined) {
            if (existing?.state === 'reserved' && existing.runId !== undefined) {
                const orphanKeys = this.occurrences.orphanSteps.get(existing.runId);
                const steps = orphanKeys ? orphanKeys.map(k => this.repo.steps.get(k)) : [];
                const sourceId = key.startsWith(BOARD_RECOVERY_KEY) ? key.slice(BOARD_RECOVERY_KEY.length, key.lastIndexOf(':')) : undefined;
                const isCreationStep = (step) => {
                    if (step.taskId !== taskId || step.runId !== existing.runId)
                        return false;
                    if (step.status === 'pending') {
                        return sourceId === undefined ? step.attempt === 0 : step.startedAt === undefined && step.finishedAt === undefined;
                    }
                    return sourceId !== undefined && step.carryOverFromRunId === sourceId
                        && (step.status === 'completed' || step.status === 'skipped');
                };
                if (steps.some((step) => !isCreationStep(step))) {
                    this.conflictedKeys.add(idempotencyKeyOf(taskId, key));
                    return undefined;
                }
                await this.repo.deleteSteps(existing.runId, orphanKeys ?? []);
            }
            if (existing !== undefined)
                await this.repo.releaseIdempotency(taskId, key);
            return undefined;
        }
        if (existing?.state === 'committed' && existing.runId === run.runId)
            return run;
        const steps = this.repo.listSteps(run.runId);
        if (run.templateSnapshot.steps.some((definition) => !steps.some((step) => step.stepId === definition.stepId && step.taskId === taskId))) {
            this.conflictedKeys.add(idempotencyKeyOf(taskId, key));
            return undefined;
        }
        await this.repairRunIndexes(run);
        if (existing === undefined) {
            await this.repo.reserveIdempotency({ taskId, key, ownerSessionId: owner, at: run.startedAt, runId: run.runId });
        }
        await this.repo.commitIdempotency(taskId, key, run.runId);
        return run;
    }
    async cancelQueued(sessionId, taskId, runId) {
        return this.lock.runExclusive(`run:${runId}`, async () => {
            const run = this.repo.requireOwnedRun(runId, sessionId);
            if (run.taskId !== taskId)
                throw new TaskEngineError('TASK_RUN_NOT_FOUND', '该任务下不存在此运行。');
            if (run.status === 'skipped') {
                await this.repo.removeActiveRun(runId);
                await this.repo.putRunIndex(run);
                return run;
            }
            if (run.status !== 'queued')
                throw new TaskEngineError('TASK_REVISION_CONFLICT', '只有等待认领的运行可以放弃。');
            const updated = await this.repo.mutateRun(runId, row => ({
                ...row, status: 'skipped', finishedAt: this.nowIso(), summary: '已放弃待认领的运行。',
                executionToken: undefined, lastHeartbeatAt: undefined, needsUserConfirmation: false,
            }));
            await this.repo.removeActiveRun(runId);
            await this.repo.putRunIndex(updated);
            this.audit.record({ name: 'task.run.finished', taskId, runId, sessionId, from: 'queued', to: 'skipped' });
            return updated;
        });
    }
    isLiveRun(run, now = this.now()) {
        return run.status === 'running' || (run.status === 'queued' && !this.isQueueExpired(run, now));
    }
    isQueueExpired(run, now) {
        return run !== undefined && isClaimExpired(run, now, this.config.staleRunAfterMinutes.get());
    }
    async expireQueuedRuns(sessionId) {
        const active = sessionId === undefined ? this.repo.listActiveRuns() : this.repo.listActiveRunsByOwner(sessionId);
        let expired = 0;
        const now = this.now();
        for (const entry of active) {
            if (!this.isQueueExpired(this.repo.getRun(entry.runId), now))
                continue;
            await this.lock.runExclusive(`run:${entry.runId}`, async () => {
                if (!this.isQueueExpired(this.repo.getRun(entry.runId), now))
                    return;
                const updated = await this.repo.mutateRun(entry.runId, row => ({
                    ...row, status: 'interrupted', finishedAt: now.toISOString(), executionToken: undefined,
                    lastHeartbeatAt: undefined, failureCategory: 'timeout', needsUserConfirmation: false,
                    interruptionReason: 'claim_expired', interruptionDetectedAt: now.toISOString(), interruptionRepairPending: true,
                    error: { code: 'TASK_RUN_INTERRUPTED', message: '排队运行超过认领期限，未开始执行。' },
                }));
                await this.completeInterruption(updated);
                this.audit.record({ name: 'task.run.finished', taskId: updated.taskId, runId: updated.runId,
                    from: 'queued', to: 'interrupted', detail: 'claim-expired' });
                expired += 1;
            });
        }
        return expired;
    }
    claimIdentity(sessionId, taskId, runId) {
        let executorIdentity;
        try {
            const identified = this.executorLiveness?.identify({ sessionId, taskId, runId });
            if (typeof identified === 'string' && identified.length > 0 && identified.length <= 256)
                executorIdentity = identified;
        }
        catch {
            // Missing or failed identity acquisition leaves termination unverified.
        }
        return { engineInstanceId: this.engineInstanceId, executorIdentity, livenessEvidence: 'heartbeat' };
    }
    observation(run) {
        try {
            return run.executorIdentity && run.engineInstanceId
                ? this.executorLiveness?.observe(run.executorIdentity) ?? 'unknown' : 'unknown';
        }
        catch {
            return 'unknown';
        }
    }
    livenessPreview(run) {
        const health = this.healthOf(run);
        if (run.status !== 'running' || !['suspected_stale', 'timeout'].includes(health.health))
            return undefined;
        const expectedGeneration = run.executionGeneration ?? 0;
        const previewVersion = createHash('sha256').update(JSON.stringify([run.runId, expectedGeneration, run.livenessVersion, run.updatedAt, run.lastHeartbeatAt, run.leaseExpiresAt])).digest('hex');
        return { expectedGeneration, previewVersion };
    }
    async verifyLiveness(input) {
        return this.ownerLock.runExclusive(input.sessionId, () => this.lock.runExclusive(`run:${input.runId}`, async () => {
            const run = this.repo.requireOwnedRun(input.runId, input.sessionId);
            if (run.taskId !== input.taskId)
                throw new TaskEngineError('TASK_RUN_NOT_FOUND', '运行不属于指定任务。');
            const previous = run.livenessReview;
            if (previous?.requestId === input.requestId) {
                if (previous.decision !== input.decision || previous.expectedGeneration !== input.expectedGeneration
                    || previous.previewVersion !== input.previewVersion) {
                    throw new TaskEngineError('TASK_REQUEST_CONFLICT', '此请求已用于另一项核验。');
                }
                await this.completeInterruption(run);
                if (previous.decision === 'executor_running' && run.status === 'running') {
                    await this.repo.refreshActiveRunLease(run.runId, run.leaseExpiresAt);
                }
                return { runId: run.runId, status: run.status, requiresRecoveryReview: run.status === 'interrupted' };
            }
            const preview = this.livenessPreview(run);
            if (!preview || preview.previewVersion !== input.previewVersion || preview.expectedGeneration !== input.expectedGeneration
                || (input.decision === 'executor_stopped' && this.observation(run) === 'alive')) {
                throw new TaskEngineError('TASK_LIVENESS_CHANGED', '运行状态或活动记录已变化，请刷新后重新核验。');
            }
            if (input.decision === 'executor_stopped' && !input.confirmed) {
                throw new TaskEngineError('TASK_LIVENESS_UNVERIFIED', '请先确认执行方已经停止，并核对外部副作用。');
            }
            const review = { decision: input.decision, expectedGeneration: input.expectedGeneration,
                previewVersion: input.previewVersion, requestId: input.requestId, at: this.nowIso() };
            const updated = input.decision === 'executor_stopped'
                ? await this.interrupt(run, 'user_confirmed', review)
                : await this.repo.mutateRun(run.runId, row => ({
                    ...row,
                    livenessReview: review,
                    ...(input.decision === 'executor_running' ? {
                        manualAliveAt: review.at, leaseExpiresAt: this.leaseFrom(review.at), staleDetectedAt: undefined,
                        livenessEvidence: 'user_confirmed',
                    } : {}),
                }));
            if (input.decision === 'executor_running')
                await this.repo.refreshActiveRunLease(updated.runId, updated.leaseExpiresAt);
            this.audit.record({ name: 'task.run.liveness', taskId: run.taskId, runId: run.runId, sessionId: input.sessionId,
                requestId: input.requestId, instanceId: run.engineInstanceId, detail: input.decision });
            return { runId: run.runId, status: updated.status, requiresRecoveryReview: updated.status === 'interrupted' };
        }));
    }
    async interrupt(run, evidence, review, report) {
        const at = this.nowIso();
        const updated = await this.repo.mutateRun(run.runId, row => ({
            ...row, status: 'interrupted', finishedAt: at, executionToken: undefined, requiresExecutionToken: true,
            executionGeneration: (row.executionGeneration ?? 0) + 1, interruptionDetectedAt: at,
            interruptionReason: evidence === 'host_confirmed' ? 'executor_terminated' : evidence === 'user_confirmed' ? 'user_confirmed' : 'agent_reported',
            livenessEvidence: evidence,
            livenessReview: review ?? row.livenessReview, interruptionRepairPending: true, needsUserConfirmation: true,
            summary: report?.summary ?? row.summary, artifacts: report?.artifacts ?? row.artifacts,
            failureCategory: report?.failureCategory ?? 'unknown',
            error: report?.error ?? { code: 'TASK_RUN_INTERRUPTED', message: evidence === 'unverified'
                    ? '执行方报告中断，恢复前请核对外部副作用。' : '已确认执行方停止，部分步骤可能已产生外部副作用。' },
        }));
        this.audit.record({ name: 'task.run.finished', taskId: run.taskId, runId: run.runId, sessionId: run.taskOwnerSessionId,
            from: run.status, to: updated.status, instanceId: run.engineInstanceId, requestId: review?.requestId, detail: evidence });
        await this.completeInterruption(updated);
        return this.repo.getRun(updated.runId) ?? updated;
    }
    async completeInterruption(run) {
        if (run.status !== 'interrupted')
            return;
        if (run.interruptionRepairPending) {
            for (const step of this.repo.listSteps(run.runId)) {
                if (step.status !== 'running')
                    continue;
                await this.repo.mutateStep(run.runId, step.stepId, row => ({
                    ...row, status: 'failed', error: { code: 'TASK_RUN_INTERRUPTED', message: '停止前的步骤结果未知，恢复前请核对。' },
                    failureCategory: 'external_side_effect', finishedAt: run.finishedAt,
                }));
            }
            await this.repo.putRunIndex(run);
            await this.repo.mutateRun(run.runId, row => ({ ...row, interruptionRepairPending: undefined }));
        }
        await this.repo.removeActiveRun(run.runId);
    }
    async repairInterruptions(sessionId) {
        const rows = sessionId === undefined ? this.repo.listRuns() : this.repo.listRunsByOwner(sessionId)
            .filter(run => run.interruptionRepairPending).slice(0, 50);
        for (const run of rows) {
            if (run.interruptionRepairPending)
                await this.lock.runExclusive(`run:${run.runId}`, async () => {
                    const current = this.repo.getRun(run.runId);
                    if (current)
                        await this.completeInterruption(current);
                });
        }
    }
    async opportunisticScan(sessionId) {
        const now = this.now().getTime();
        if (now - (this.lastScans.get(sessionId) ?? -Infinity) < this.config.healthScanIntervalSeconds.get() * 1000)
            return;
        if (this.lastScans.size >= 1000 && !this.lastScans.has(sessionId))
            this.lastScans.delete(this.lastScans.keys().next().value);
        this.lastScans.set(sessionId, now);
        try {
            await this.scanStale({ startup: false, sessionId, opportunistic: true });
        }
        catch (error) {
            this.lastScans.delete(sessionId);
            throw error;
        }
    }
    /** Reads health from authoritative rows under the same lock as heartbeat and step writes. */
    async scanStale(options) {
        return this.lock.runExclusive('health-scan', async () => {
            const now = this.now();
            const at = now.toISOString();
            let scanned = 0;
            let suspected = 0;
            let interrupted = await this.expireQueuedRuns(options.sessionId);
            if (!options.startup && !options.opportunistic && options.sessionId !== undefined)
                await this.repairInterruptions(options.sessionId);
            const active = options.sessionId === undefined ? this.repo.listActiveRuns() : this.repo.listActiveRunsByOwner(options.sessionId);
            const eligible = active.filter(entry => {
                const run = this.repo.getRun(entry.runId);
                return run?.status === 'running' || run?.status === 'interrupted';
            });
            const scope = options.sessionId ?? '';
            const after = this.scanCursors.get(scope);
            const ordered = options.startup ? eligible : eligible.sort((a, b) => a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0);
            const offset = after === undefined ? 0 : ordered.findIndex(entry => entry.runId > after);
            const start = Math.max(0, offset);
            const candidates = options.startup ? ordered : ordered.slice(start, start + 50);
            for (const entry of candidates) {
                await this.lock.runExclusive(`run:${entry.runId}`, async () => {
                    const run = this.repo.getRun(entry.runId);
                    if (!run || (options.sessionId !== undefined && run.taskOwnerSessionId !== options.sessionId))
                        return;
                    if (run.status === 'interrupted')
                        await this.completeInterruption(run);
                    if (run.status !== 'running')
                        return;
                    scanned += 1;
                    const evidence = this.observation(run);
                    if (evidence === 'terminated') {
                        await this.interrupt(run, 'host_confirmed');
                        interrupted += 1;
                    }
                    else if (evidence !== 'alive' && run.staleDetectedAt === undefined &&
                        (isOlderThanMinutes([run.lastHeartbeatAt, run.manualAliveAt].filter(Boolean).sort().at(-1) ?? run.updatedAt, this.config.staleRunAfterMinutes.get(), now.getTime())
                            || (run.leaseExpiresAt !== undefined && toMillis(run.leaseExpiresAt) <= now.getTime()))) {
                        await this.repo.mutateRun(run.runId, row => ({ ...row, staleDetectedAt: at, livenessEvidence: 'unverified' }));
                        this.audit.record({ name: 'task.run.liveness', taskId: run.taskId, runId: run.runId,
                            instanceId: run.engineInstanceId, sessionId: run.taskOwnerSessionId, detail: 'suspected' });
                        suspected += 1;
                    }
                });
            }
            if (options.startup || start + candidates.length >= ordered.length)
                this.scanCursors.delete(scope);
            else if (candidates.length > 0) {
                if (this.scanCursors.size >= 1000 && !this.scanCursors.has(scope))
                    this.scanCursors.delete(this.scanCursors.keys().next().value);
                this.scanCursors.set(scope, candidates.at(-1).runId);
            }
            if (!options.opportunistic || scanned > 0 || interrupted > 0) {
                const meta = this.repo.readMetaState() ?? { schemaVersion: 2, appliedMigrations: {} };
                await this.repo.writeMetaState({ ...meta, lastRecoveryScanAt: at });
            }
            return { scanned, suspected, interrupted, scannedAt: at };
        });
    }
    // -------------------------------------------------------------------------
    // Reads
    // -------------------------------------------------------------------------
    /**
     * History page.
     *
     * Keyset pagination on (startedAt, runId): a cursor names the last row shown,
     * so a page never repeats or skips rows that share a timestamp, and the
     * index is filtered by task before selecting the requested window.
     */
    history(input) {
        this.repo.requireOwnedTask(input.taskId, input.sessionId);
        const limit = clampLimit(input.limit, HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT);
        const cursor = decodeCursor(input.cursor);
        const { rows, hasMore, total } = this.repo.listRunIndexByTask(input.taskId, {
            status: input.status,
            before: cursor === undefined ? undefined : { startedAt: cursor.u, runId: cursor.i },
            limit,
        });
        const mapped = [];
        for (const row of rows) {
            const run = this.repo.getRun(row.runId);
            if (run === undefined)
                continue;
            mapped.push(this.toHistoryRow(run, this.repo.listSteps(run.runId)));
        }
        const last = rows.at(-1);
        return {
            rows: mapped,
            nextCursor: hasMore && last !== undefined ? encodeCursor({ u: last.startedAt, i: last.runId }) : undefined,
            total,
        };
    }
    /** Repair a run whose cached summary drifted from its steps. */
    async reconcileRun(runId) {
        const run = this.repo.getRun(runId);
        if (run === undefined)
            throw new TaskEngineError('TASK_RUN_NOT_FOUND', `运行 ${runId} 不存在。`);
        const steps = this.repo.listSteps(runId);
        const progress = inspectSnapshotSteps(run.templateSnapshot.steps, steps).progress;
        const currentStepId = firstPendingStep(steps)?.stepId;
        const drift = progress.percent !== run.progress
            || progress.done !== run.requiredCompleted
            || progress.total !== run.requiredTotal
            || currentStepId !== run.currentStepId;
        if (!drift)
            return { run, repaired: false };
        const fixed = await this.repo.mutateRun(runId, (row) => ({
            ...row,
            progress: progress.percent,
            requiredCompleted: progress.done,
            requiredTotal: progress.total,
            currentStepId,
        }));
        await this.repo.putRunIndex(fixed);
        return { run: fixed, repaired: true };
    }
    async stepsOf(runId) {
        return this.repo.listSteps(runId);
    }
    countActiveRuns(ownerSessionId) {
        return this.repo.listActiveRunsByOwner(ownerSessionId).length;
    }
    countBlockedRuns(ownerSessionId) {
        return this.repo.listRunsByOwner(ownerSessionId)
            .filter((run) => run.status === 'blocked').length;
    }
    countInterruptedRuns(ownerSessionId) {
        return this.repo.listRunsByOwner(ownerSessionId)
            .filter((run) => run.status === 'interrupted').length;
    }
    healthOf(run, now = this.now()) {
        return runHealth(run, now, {
            timeoutMinutes: this.config.defaultTimeoutMinutes.get(),
            staleMinutes: this.config.staleRunAfterMinutes.get(),
        });
    }
    // -------------------------------------------------------------------------
    // Maintenance
    // -------------------------------------------------------------------------
    /**
     * Delete expired terminal runs in bounded batches.
     *
     * Never touches a run that still occupies a slot, and never touches steps of
     * a run it is not deleting, so an interrupted prune costs at most one run.
     */
    async prune(batchSize = 200) {
        this.occurrences ??= inspectOccurrences(this.repo.domain);
        const retentionDays = this.config.historyRetentionDays.get();
        const cutoff = daysAgoIso(retentionDays, this.now().getTime());
        let runsDeleted = 0;
        let stepsDeleted = 0;
        const expired = [];
        const eligible = (run) => {
            if (!isTerminalRun(run.status) || run.interruptionRepairPending || this.occurrences.unsafe.has(run.runId))
                return false;
            const end = run.finishedAt ?? run.updatedAt;
            if (!parseInstant(end) ||
                (run.idempotencyKey && this.conflictedKeys.has(idempotencyKeyOf(run.taskId, run.idempotencyKey))))
                return false;
            if (run.pruneCutoff !== undefined && (!validPrune(run, this.repo.getTask(run.taskId)) || this.repo.activeRuns.get(run.runId)))
                return false;
            if (!original(run))
                return compareTimes(end, cutoff) < 0;
            const task = this.repo.getTask(run.taskId);
            const key = identity(run);
            if (!key ||
                !task ||
                task.ownerSessionId !== run.taskOwnerSessionId ||
                !parseInstant(run.occurrenceKey) ||
                this.occurrences.conflicts.has(key) ||
                this.occurrences.frozen.has(task.taskId) ||
                this.occurrences.frozenRules.has(JSON.stringify([task.taskId, run.scheduleId])))
                return false;
            const ref = task.scheduleRef;
            const current = ref?.scheduleId === run.scheduleId;
            if (current && invalidProtection(ref))
                return false;
            if (!current && !task.retiredScheduleIds?.includes(run.scheduleId))
                return false;
            const boundary = run.pruneCutoff ?? cutoff;
            if (run.pruneCutoff &&
                (!parseInstant(boundary) ||
                    (current && (!ref?.replayFloorAt || compareTimes(ref.replayFloorAt, boundary) < 0))))
                return false;
            return compareTimes(end, boundary) < 0 && compareTimes(run.occurrenceKey, boundary) < 0;
        };
        const ordinary = [];
        for (const run of this.repo.listRuns()) {
            if (expired.length >= batchSize)
                break;
            if (run.pruneCutoff !== undefined) {
                if (eligible(run))
                    expired.push(run);
            }
            else if (ordinary.length < batchSize && eligible(run))
                ordinary.push(run);
        }
        expired.push(...ordinary.slice(0, batchSize - expired.length));
        const stepKeys = expired.length
            ? this.repo.stepKeysByRun(new Set(expired.map(run => run.runId)))
            : new Map();
        const remove = async (candidate) => {
            let run = this.repo.getRun(candidate.runId);
            if (!run || !eligible(run))
                return;
            if (original(run) && !run.pruneCutoff) {
                if (this.repo.requireTask(run.taskId).scheduleRef?.scheduleId === run.scheduleId) {
                    await this.repo.protectSchedule(run.taskId, run.scheduleId, cutoff);
                }
                // A durable intent distinguishes interrupted cascades from missing execution evidence.
                run = await this.repo.runs.update(run.runId, row => ({ ...row, pruneCutoff: cutoff }));
            }
            const source = this.recoverySource(run);
            if (source && !source.recoveryCheckpoint?.claimed) {
                await this.repo.checkpointRecovery(source.runId, run.runId, this.claimedRecovery(run));
            }
            const result = await this.repo.deleteRunCascade(run, stepKeys.get(run.runId) ?? []);
            runsDeleted += Number(result.runDeleted);
            stepsDeleted += result.stepsDeleted;
            if (!result.runDeleted)
                return;
            const id = identity(run);
            if (id)
                this.occurrences.byKey.delete(id);
            if (run.idempotencyKey && this.repo.getIdempotency(run.taskId, run.idempotencyKey)?.runId === run.runId) {
                await this.repo.releaseIdempotency(run.taskId, run.idempotencyKey);
            }
        };
        for (const candidate of expired) {
            if (original(candidate))
                await this.ownerLock.runExclusive(candidate.taskOwnerSessionId, () => remove(candidate));
            else
                await remove(candidate);
        }
        const at = this.nowIso();
        const meta = this.repo.readMetaState() ?? { schemaVersion: 2, appliedMigrations: {} };
        await this.repo.writeMetaState({ ...meta, lastPruneAt: at });
        return { runsDeleted, stepsDeleted, at };
    }
    // -------------------------------------------------------------------------
    // Internals
    // -------------------------------------------------------------------------
    idempotencyKeyFor(input) {
        if (input.idempotencyKey !== undefined && input.idempotencyKey !== '')
            return input.idempotencyKey.slice(0, 300);
        if (input.manualRunId !== undefined && input.manualRunId !== '')
            return `manual:${input.manualRunId}`.slice(0, 300);
        return undefined;
    }
    /**
     * Reject before creating anything: the counts come from the active-run index,
     * which holds exactly the rows that occupy a slot.
     */
    assertConcurrency(taskId, ownerSessionId, queue, exceptRunId) {
        const activeForTask = this.repo.listActiveRunsByTask(taskId).filter(row => {
            const run = this.repo.getRun(row.runId);
            return row.runId !== exceptRunId && run !== undefined && occupiesSlot(run.status);
        });
        const maxPerTask = this.config.maxParallelRunsPerTask.get();
        if (activeForTask.length >= maxPerTask) {
            // Point the caller at the run that is in the way: "already running" alone
            // leaves an agent guessing which run to wait for.
            throw new TaskEngineError('TASK_ALREADY_RUNNING', `任务 ${taskId} 已有 ${activeForTask.length} 个运行在执行（上限 ${maxPerTask}）。`, { relatedRunId: activeForTask[0]?.runId });
        }
        const activeForOwner = this.repo.listActiveRunsByOwner(ownerSessionId).filter(row => row.runId !== exceptRunId && this.repo.getRun(row.runId)?.status === (queue ? 'queued' : 'running'));
        const maxPerOwner = this.config.maxActiveRunsPerOwner.get();
        if (activeForOwner.length >= maxPerOwner) {
            throw new TaskEngineError('TASK_MAX_CONCURRENCY', `当前会话已有 ${activeForOwner.length} 个运行（上限 ${maxPerOwner}），请等待其中一个结束后再试。`, { relatedRunId: activeForOwner[0]?.runId });
        }
    }
    buildFreshSteps(runId, taskId, definitions, at) {
        return [...definitions]
            .sort((a, b) => a.order - b.order)
            .map((definition) => ({
            runId,
            stepId: definition.stepId,
            taskId,
            order: definition.order,
            title: definition.title,
            required: definition.required,
            status: 'pending',
            attempt: 0,
            retryPolicy: definition.retryPolicy ?? DEFAULT_RETRY_POLICY,
            updatedAt: at,
        }));
    }
    async findIdempotentRun(task, key) {
        if (key === undefined)
            return undefined;
        const storageKey = idempotencyKeyOf(task.taskId, key);
        const assertNoConflict = () => {
            if (this.conflictedKeys.has(storageKey)) {
                throw new TaskEngineError('TASK_STORAGE_ERROR', '此触发键关联的运行记录存在冲突，请检查引擎完整性诊断后再试。', { retryable: false });
            }
        };
        assertNoConflict();
        const existing = this.repo.getIdempotency(task.taskId, key);
        if (!existing)
            return undefined;
        const run = existing.runId === undefined ? undefined : this.repo.getRun(existing.runId);
        if (existing.state === 'committed' && run?.idempotencyKey === key
            && run.taskId === task.taskId && run.taskOwnerSessionId === task.ownerSessionId
            && existing.ownerSessionId === task.ownerSessionId) {
            return run;
        }
        const candidates = this.repo.listRunsByTask(task.taskId).filter((candidate) => candidate.idempotencyKey === key);
        const recovered = await this.recoverIdempotency(task.taskId, key, candidates);
        assertNoConflict();
        return recovered;
    }
    async persistCreation(run, steps) {
        // Reserve before writing steps so startup can repair or clear an interrupted write.
        if (run.idempotencyKey !== undefined) {
            const existing = await this.repo.reserveIdempotency({
                taskId: run.taskId, key: run.idempotencyKey,
                ownerSessionId: run.taskOwnerSessionId, at: run.startedAt, runId: run.runId,
            });
            if (existing !== undefined) {
                throw new TaskEngineError('TASK_ALREADY_RUNNING', '同一触发键正在创建运行，请稍后重试。');
            }
        }
        try {
            await this.repo.putSteps(steps);
            await this.repo.insertRun(run);
            if (occupiesSlot(run.status))
                await this.repo.addActiveRun(run);
            await this.repo.putRunIndex(run);
            if (run.idempotencyKey !== undefined)
                await this.repo.commitIdempotency(run.taskId, run.idempotencyKey, run.runId);
        }
        catch (error) {
            // An uncertain scheduled write must survive until startup inspection.
            if (!original(run))
                await this.rollbackCreation(run);
            throw error;
        }
    }
    async rollbackCreation(run) {
        try {
            await this.repo.deleteRunIndex(run);
            await this.repo.removeActiveRun(run.runId);
            await this.repo.runs.delete(run.runId);
            await this.repo.deleteSteps(run.runId);
            if (run.idempotencyKey !== undefined)
                await this.repo.releaseIdempotency(run.taskId, run.idempotencyKey);
        }
        catch {
            // Keep the reservation when rollback stops halfway; a retry can inspect it.
            this.audit.record({ name: 'task.run.finished', taskId: run.taskId, runId: run.runId, detail: '创建回滚未完成，请检查存储完整性' });
        }
    }
    /** Recompute the run's cached summary from the step rows after a step write. */
    async syncRunSummary(runId, steps, liveness) {
        const currentStepId = firstPendingStep(steps)?.stepId;
        return this.repo.mutateRun(runId, (row) => {
            const progress = inspectSnapshotSteps(row.templateSnapshot.steps, steps).progress;
            return {
                ...row,
                status: row.status === 'queued' ? 'running' : row.status,
                progress: progress.percent,
                requiredCompleted: progress.done,
                requiredTotal: progress.total,
                currentStepId,
                lastHeartbeatAt: liveness.lastHeartbeatAt ?? row.lastHeartbeatAt,
                leaseExpiresAt: liveness.leaseExpiresAt ?? row.leaseExpiresAt,
                staleDetectedAt: liveness.staleDetectedAt,
            };
        });
    }
    requiresConfirmation(steps) {
        const failed = failedSteps(steps);
        if (failed.length === 0)
            return false;
        return failed.some((step) => (step.retryPolicy ?? DEFAULT_RETRY_POLICY) !== 'safe_retry');
    }
    assertCanReport(run, token) {
        if (run.status === 'queued') {
            throw new TaskEngineError('TASK_STEP_ORDER_INVALID', '运行正在等待 Agent 认领，请先调用 task_run_begin。');
        }
        if (run.status !== 'running') {
            throw new TaskEngineError('TASK_STEP_ORDER_INVALID', '运行已阻塞，请通过恢复流程创建新的运行。');
        }
        this.assertToken(run, token);
    }
    assertToken(run, token) {
        if (!token) {
            if (run.requiresExecutionToken || run.boardRecoveryPreview !== undefined) {
                throw new TaskEngineError('TASK_PERMISSION_DENIED', '请携带开始或认领该运行时返回的 executionToken。');
            }
            return;
        }
        if ((run.executionToken !== undefined || run.requiresExecutionToken || run.boardRecoveryPreview !== undefined) && token !== run.executionToken) {
            throw new TaskEngineError('TASK_RUN_INTERRUPTED', '执行凭证已失效，请使用当前运行返回的 executionToken。');
        }
    }
    tokenWarning(run, token) {
        return !token && run.executionToken && !run.requiresExecutionToken
            ? '此运行创建于旧版兼容期，建议后续调用携带 executionToken。' : undefined;
    }
    newExecutionToken(runId, generation) {
        return `exec_${runId}_${generation}_${randomBytes(16).toString('hex')}`;
    }
    leaseFrom(at) {
        const millis = toMillis(at) || this.now().getTime();
        return new Date(millis + this.config.staleRunAfterMinutes.get() * 60_000).toISOString();
    }
    nowIso() {
        return this.now().toISOString();
    }
    toHistoryRow(run, steps) {
        const row = {
            steps: steps.map((step) => ({
                stepId: step.stepId,
                order: step.order,
                title: step.title,
                status: step.status,
                required: step.required,
            })),
            runId: run.runId,
            taskId: run.taskId,
            status: run.status,
            triggerType: run.triggerType,
            taskRevision: run.taskRevision,
            startedAt: run.startedAt,
            progress: run.progress,
            requiredCompleted: run.requiredCompleted,
            requiredTotal: run.requiredTotal,
        };
        if (run.finishedAt !== undefined)
            row.finishedAt = run.finishedAt;
        if (run.summary !== undefined)
            row.summary = run.summary;
        if (run.error !== undefined)
            row.error = run.error;
        if (run.failureCategory !== undefined)
            row.failureCategory = run.failureCategory;
        if (run.resumesRunId !== undefined)
            row.resumesRunId = run.resumesRunId;
        if (run.needsUserConfirmation !== undefined)
            row.needsUserConfirmation = run.needsUserConfirmation;
        return row;
    }
}
export { runIndexKey, orderedSteps, runTransitionProblem };
