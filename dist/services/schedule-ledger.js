/**
 * Schedule operation journal.
 *
 * The host owns the schedule; the task row owns the reference to it. Those are
 * two writes that cannot be one transaction, so every mutation leaves a row
 * behind *before* the host is called. If the process dies in between, the next
 * boot finds the row and either finishes the job or reports exactly what it
 * could not decide — it never assumes the call did not happen, and it never
 * blindly creates or deletes a second time.
 */
import { TaskEngineError, sanitizeMessage } from '../errors.js';
import { KeyedMutex } from '../utils/mutex.js';
import { newRunId } from '../utils/id.js';
import { describeTiming, sameScheduleTiming, scheduleTimingMetadata, toHostTiming } from './schedule-adapter.js';
/** The current host or journal state proves this operation can be closed as unsuccessful. */
class NotAppliedError extends Error {
}
export class ScheduleLedger {
    repo;
    adapter;
    audit;
    now;
    ownerLock;
    constructor(repo, adapter, audit, now, ownerLock = new KeyedMutex()) {
        this.repo = repo;
        this.adapter = adapter;
        this.audit = audit;
        this.now = now;
        this.ownerLock = ownerLock;
    }
    /**
     * Journal one mutation.
     *
     * Persist `processing` before calling the host. A crash in that phase leaves
     * the outcome uncertain until reconciliation can compare the records.
     */
    async run(input, work) {
        const at = this.now().toISOString();
        const op = {
            operationId: newRunId(),
            taskId: input.task.taskId,
            ownerSessionId: input.task.ownerSessionId,
            scheduleId: input.scheduleId,
            taskRevision: input.task.revision,
            taskStatus: input.taskStatus,
            action: input.action,
            status: 'pending',
            timing: input.timing === undefined ? undefined : input.timing,
            createdAt: at,
            updatedAt: at,
        };
        await this.repo.putScheduleOp(op);
        const processing = { ...op, status: 'processing', updatedAt: this.now().toISOString() };
        await this.repo.putScheduleOp(processing);
        try {
            const result = await work(processing);
            const scheduleId = result?.scheduleId ?? processing.scheduleId;
            const settled = {
                ...processing,
                status: 'succeeded',
                scheduleId,
                updatedAt: this.now().toISOString(),
                reconciledAt: this.now().toISOString(),
            };
            await this.repo.putScheduleOp(settled);
            this.audit.record({
                name: 'task.schedule.changed',
                taskId: op.taskId,
                sessionId: input.sessionId,
                from: String(op.status),
                to: 'succeeded',
                detail: `${op.action}${scheduleId === undefined ? '' : ` ${scheduleId}`}`,
            });
            return { result, op: settled };
        }
        catch (error) {
            // A validation or availability failure happens before the host is called,
            // so it is a definitive failure: parking it in `reconciling` would leave a
            // journal row nobody can ever settle.
            const rejected = error instanceof TaskEngineError
                && (error.code === 'TASK_INVALID_ARGUMENTS' || error.code === 'TASK_SCHEDULE_UNAVAILABLE'
                    || error.code === 'TASK_PERMISSION_DENIED');
            const settledAt = this.now().toISOString();
            const uncertain = {
                ...processing,
                status: rejected ? 'failed' : 'reconciling',
                lastError: sanitizeMessage(error instanceof Error ? error.message : String(error)),
                updatedAt: settledAt,
                ...(rejected ? { reconciledAt: settledAt } : {}),
            };
            await this.repo.putScheduleOp(uncertain).catch(() => undefined);
            this.audit.record({
                name: 'task.schedule.changed',
                taskId: op.taskId,
                sessionId: input.sessionId,
                from: String(processing.status),
                to: String(uncertain.status),
                detail: `${op.action} ${firstLine(uncertain.lastError)}`,
            });
            throw error;
        }
    }
    /** Reconcile persisted intents under the same owner lock as live mutations. */
    async reconcile() {
        const at = this.now().toISOString();
        const report = { checked: 0, settled: 0, ambiguous: 0, failed: 0, checkedAt: at, notes: [] };
        for (const snapshot of this.repo.listUnsettledScheduleOps()) {
            await this.ownerLock.runExclusive(snapshot.ownerSessionId, async () => {
                const op = this.repo.getScheduleOp(snapshot.operationId);
                if (!op || op.reconciledAt !== undefined || op.status === 'succeeded')
                    return;
                report.checked += 1;
                let status = 'succeeded';
                let reason;
                let scheduleId = op.scheduleId;
                try {
                    if (op.status === 'pending') {
                        status = 'failed';
                        reason = '操作在发送至宿主前中断，请重试原操作。';
                    }
                    else {
                        scheduleId = await this.reconcileOperation(op, at);
                    }
                }
                catch (error) {
                    status = error instanceof NotAppliedError ? 'failed' : 'reconciling';
                    reason = sanitizeMessage(error instanceof Error ? error.message : String(error), 400);
                }
                const reconcileAttempts = (op.reconcileAttempts ?? 0) + 1;
                if (status === 'reconciling' && reconcileAttempts >= 5) {
                    status = 'failed_needs_user';
                    reason = '已停止自动对账。请在宿主核对规则后，使用 task_schedule 的 reconcile 操作。' + (reason ?? '');
                }
                await this.mark({ ...op, scheduleId, reconcileAttempts }, status, reason, at);
                if (status === 'succeeded')
                    report.settled += 1;
                else if (status === 'failed' || status === 'failed_needs_user')
                    report.failed += 1;
                else
                    report.ambiguous += 1;
                if (reason !== undefined)
                    report.notes.push(`${op.operationId}: ${reason}`);
            });
        }
        const meta = this.repo.readMetaState() ?? { schemaVersion: 2, appliedMigrations: {} };
        await this.repo.writeMetaState({ ...meta, lastScheduleReconcileAt: at });
        if (report.checked > 0) {
            this.audit.record({
                name: 'task.schedule.changed',
                to: 'reconciled',
                detail: `${report.settled} settled / ${report.ambiguous} ambiguous / ${report.failed} failed`,
            });
        }
        return report;
    }
    /** Retry a single journal entry without sending a schedule mutation to the host. */
    async retry(input) {
        return this.ownerLock.runExclusive(input.sessionId, async () => {
            const task = this.repo.requireOwnedTask(input.taskId, input.sessionId);
            const op = this.repo.getScheduleOp(input.operationId);
            if (!op || op.taskId !== task.taskId || op.ownerSessionId !== input.sessionId) {
                throw new TaskEngineError('TASK_SCHEDULE_FAILED', '该任务没有此定时操作记录。');
            }
            if (!input.confirmed)
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请先核对宿主规则并确认对账。');
            if (op.status === 'succeeded' || (op.status === 'failed' && op.reconciledAt))
                return { task, op };
            if (task.revision !== input.expectedRevision) {
                throw new TaskEngineError('TASK_REVISION_CONFLICT', '任务版本已变化，请重新读取定时状态。');
            }
            if (op.status !== 'reconciling' && op.status !== 'failed_needs_user') {
                throw new TaskEngineError('TASK_SCHEDULE_FAILED', '该定时操作当前无法人工对账。');
            }
            const at = this.now().toISOString();
            let scheduleId = op.scheduleId;
            let status = 'succeeded';
            let reason;
            try {
                scheduleId = await this.reconcileOperation(op, at, true);
            }
            catch (error) {
                reason = sanitizeMessage(error instanceof Error ? error.message : String(error), 400);
                if (!(error instanceof NotAppliedError)) {
                    throw new TaskEngineError('TASK_SCHEDULE_FAILED', '仍无法安全完成对账。' + reason);
                }
                status = 'failed';
            }
            const settled = await this.mark({ ...op, scheduleId }, status, reason, at);
            this.audit.record({ name: 'task.schedule.changed', taskId: task.taskId, sessionId: input.sessionId,
                from: op.status, to: status, source: 'task_schedule:reconcile', detail: op.operationId });
            return { task: this.repo.requireOwnedTask(task.taskId, input.sessionId), op: settled };
        });
    }
    async reconcileOperation(op, at, confirmedRetry = false) {
        if (!this.adapter.available)
            throw new Error('宿主未挂载 Schedule，启用 Schedule 后重启插件以重新对账。');
        const task = this.repo.getTask(op.taskId);
        if (task?.ownerSessionId !== op.ownerSessionId)
            throw new Error('无法确认操作归属，请核验任务与规则。');
        const ref = task.scheduleRef;
        const isClosedFailure = (other) => other.status === 'failed' && other.reconciledAt !== undefined;
        const competing = this.repo.listScheduleOps(task.taskId).filter(other => other.operationId !== op.operationId && other.ownerSessionId === op.ownerSessionId
            && !isClosedFailure(other)
            && other.createdAt >= op.createdAt
            && (other.taskRevision === undefined || op.taskRevision === undefined || other.taskRevision >= op.taskRevision));
        const newerSucceeded = competing.some(other => other.status === 'succeeded'
            && (other.createdAt > op.createdAt
                || (other.taskRevision !== undefined && op.taskRevision !== undefined && other.taskRevision > op.taskRevision))
            && ((other.action === 'delete' && other.scheduleId === op.scheduleId && ref?.scheduleId !== other.scheduleId)
                || (other.scheduleId !== undefined && other.scheduleId === ref?.scheduleId
                    && (other.action === 'create' || (other.scheduleId === op.scheduleId
                        && (other.action === op.action || (['pause', 'resume'].includes(other.action) && ['pause', 'resume'].includes(op.action))))))));
        if (confirmedRetry && op.action !== 'create' && newerSucceeded) {
            throw new NotAppliedError('这条历史操作已被较新的成功操作覆盖，已结案。');
        }
        const orthogonalSucceeded = (other) => other.status === 'succeeded'
            && other.scheduleId !== undefined && other.scheduleId === op.scheduleId
            && ((op.action === 'update' && (other.action === 'pause' || other.action === 'resume'))
                || ((op.action === 'pause' || op.action === 'resume') && other.action === 'update'));
        const blockingCompeting = competing.filter(other => !orthogonalSucceeded(other));
        // Local-only reconciliation never replays a host write or a task status change.
        const canRepair = op.taskRevision !== undefined && op.taskStatus === undefined
            && (op.taskRevision === task.revision || (confirmedRetry && op.action !== 'create' && op.taskRevision < task.revision))
            && blockingCompeting.length === 0;
        const timing = op.timing;
        let hostTiming;
        try {
            hostTiming = timing === undefined ? undefined : toHostTiming(timing, new Date(op.createdAt));
        }
        catch (error) {
            throw new NotAppliedError(`参数无法转换成宿主定时规则，原请求未发送：${error instanceof Error ? error.message : String(error)}`);
        }
        if (op.action === 'create') {
            const matches = await this.adapter.findByTaskId(task.taskId, task.ownerSessionId);
            const live = matches[0];
            if (matches.length === 0) {
                if ((op.scheduleId !== undefined && await this.adapter.view(op.scheduleId))
                    || await this.adapter.hasTaskHint(task.taskId, task.ownerSessionId)) {
                    throw new Error('宿主存在与该任务相关的规则但无法精确匹配，请在宿主核对创建结果。');
                }
                throw new NotAppliedError('创建未在宿主生效：没有找到该任务的任何定时规则。');
            }
            if (!live || matches.length !== 1)
                throw new Error(`找到 ${matches.length} 条候选规则，请在宿主核对创建结果。`);
            if (op.scheduleId !== undefined && op.scheduleId !== live.id)
                throw new Error('候选规则与操作记录不一致。');
            if (ref?.scheduleId === live.id)
                return live.id;
            // Only an explicit retry may reattach an older create after template edits.
            const canReattach = confirmedRetry && op.taskRevision !== undefined && op.taskRevision < task.revision
                && op.taskStatus === undefined && (task.status === 'active' || live.status === 'paused')
                && !this.repo.listScheduleOps(task.taskId).some(other => other.operationId !== op.operationId
                    && !isClosedFailure(other)
                    && other.createdAt >= op.createdAt);
            if ((!canRepair && !canReattach) || ref || task.status === 'archived' || !timing || !hostTiming
                || !sameScheduleTiming(live.timing, hostTiming) || (live.status !== 'active' && live.status !== 'paused')) {
                throw new Error('无法确认候选规则可安全关联，请在宿主核对规则及任务版本。');
            }
            const state = live.status;
            await this.repo.mutateTask(task.taskId, task.revision, (current) => ({
                ...current,
                revision: current.revision + 1,
                scheduleRef: {
                    scheduleId: live.id, timingKind: timing.kind, timing: hostTiming, state, ...scheduleTimingMetadata(hostTiming, live.scheduledAt),
                    title: live.title.slice(0, 120), createdAt: at, updatedAt: at,
                },
            }));
            return live.id;
        }
        const id = op.scheduleId;
        if (id === undefined)
            throw new Error('缺少规则 ID，请在宿主核验操作结果。');
        const live = await this.adapter.view(id);
        const taskStatusApplied = op.taskStatus === undefined || task.status === op.taskStatus;
        if (op.action === 'delete') {
            if (!live && ref?.scheduleId !== id && taskStatusApplied)
                return id;
            if (live || !canRepair || ref?.scheduleId !== id) {
                if (confirmedRetry && live && ref?.scheduleId === id && taskStatusApplied && this.matchesLocalRef(ref, live)) {
                    throw new NotAppliedError('宿主规则仍在，且与当前本地关联一致。旧删除操作已结案。');
                }
                throw new Error('无法确认删除已完成，请核验宿主规则并重试原操作。');
            }
            await this.repo.mutateTask(task.taskId, task.revision, (current) => {
                const next = { ...current, revision: current.revision + 1,
                    retiredScheduleIds: this.repo.retiredIdsAfterDelete(current, id) };
                delete next.scheduleRef;
                return next;
            });
            return id;
        }
        const expectedState = op.action === 'pause' ? 'paused' : 'active';
        const applied = live !== undefined && (op.action === 'update'
            ? hostTiming !== undefined && sameScheduleTiming(live.timing, hostTiming)
            : live.status === expectedState);
        if (!applied || ref?.scheduleId !== id) {
            if (confirmedRetry && !applied && live && ref?.scheduleId === id && taskStatusApplied && this.matchesLocalRef(ref, live)) {
                throw new NotAppliedError('宿主规则与当前本地关联一致，旧操作未生效或已取消。');
            }
            const detail = op.action === 'update' && hostTiming
                ? ` 预期 ${describeTiming(hostTiming)}，宿主 ${live?.timing ? describeTiming(live.timing) : '无可核对时间'}。` : '';
            throw new Error('宿主状态与预期不一致，请核验规则并重试原操作。' + detail);
        }
        const localApplied = op.action === 'update' ? sameScheduleTiming(ref.timing, hostTiming) : ref.state === expectedState;
        if (localApplied && taskStatusApplied)
            return id;
        if (!canRepair)
            throw new Error('本地关联仍未确认，请核验任务版本并重试原操作。');
        await this.repo.mutateTask(task.taskId, task.revision, (current) => {
            if (current.scheduleRef?.scheduleId !== id)
                throw new Error('规则已更换，请重新核对。');
            const scheduleRef = { ...current.scheduleRef, updatedAt: at };
            delete scheduleRef.lastError;
            if (op.action === 'update' && timing && hostTiming) {
                scheduleRef.timing = hostTiming;
                Object.assign(scheduleRef, scheduleTimingMetadata(hostTiming, live?.scheduledAt));
                scheduleRef.timingKind = timing.kind;
            }
            else {
                scheduleRef.state = expectedState;
                if (op.action === 'resume')
                    scheduleRef.acceptOccurrencesFrom = op.createdAt;
            }
            return { ...current, scheduleRef, revision: current.revision + 1 };
        });
        return id;
    }
    matchesLocalRef(ref, live) {
        return ref.state === live.status && ref.timing !== undefined && sameScheduleTiming(ref.timing, live.timing);
    }
    /** Human description of the journal row, for diagnostics and the UI. */
    describe(op) {
        const timing = op.timing === undefined ? '' : ` · ${describeTiming(op.timing)}`;
        return `${op.action} ${op.status}${timing}${op.lastError === undefined ? '' : `（${firstLine(op.lastError)}）`}`;
    }
    async mark(op, status, lastError, at) {
        const next = {
            ...op,
            status,
            lastError: lastError === undefined ? undefined : sanitizeMessage(lastError),
            updatedAt: at,
            reconciledAt: status === 'reconciling' ? undefined : at,
        };
        try {
            await this.repo.putScheduleOp(next);
        }
        catch (error) {
            throw error instanceof TaskEngineError ? error : new TaskEngineError('TASK_STORAGE_ERROR', `写入定时操作记录失败：${String(error)}`);
        }
        return next;
    }
}
function firstLine(text) {
    if (text === undefined)
        return '';
    const line = text.split('\n')[0] ?? '';
    return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}
