import { TaskEngineError } from '../errors.js';
import { boardExecutionPrompt } from '../prompt/guidance.js';
import { KeyedMutex } from '../utils/mutex.js';
import { canonicalRuntimeInputs, resolveRuntimeInputs } from './task-service.js';
export class ExecutionDispatchService {
    repo;
    runs;
    config;
    audit;
    now;
    adapter;
    requests = new KeyedMutex();
    constructor(repo, runs, config, audit, now, adapter) {
        this.repo = repo;
        this.runs = runs;
        this.config = config;
        this.audit = audit;
        this.now = now;
        this.adapter = adapter;
    }
    capabilities() {
        const enabled = this.config.autoDispatchEnabled.get();
        const available = this.adapter?.available === true;
        return {
            autoDispatchAvailable: enabled && available,
            composerAvailable: false,
            reason: !available ? '宿主没有已验证的会话投递入口，请复制指令。'
                : !enabled ? '自动投递已关闭，请复制指令。' : undefined,
        };
    }
    async start(sessionId, taskId, expectedRevision, requestId, runtimeInputs) {
        return this.requests.runExclusive(sessionId, async () => {
            const task = this.repo.requireOwnedTask(taskId, sessionId);
            const usedDispatchId = this.repo.findBoardDispatchAttempt(sessionId, requestId);
            if (usedDispatchId && usedDispatchId.requestId !== requestId) {
                throw new TaskEngineError('TASK_REQUEST_CONFLICT', '此请求 ID 已用于投递。');
            }
            let row = this.repo.getBoardRunRequest(sessionId, requestId);
            if (row && (row.taskId !== taskId || row.expectedRevision !== expectedRevision)) {
                throw new TaskEngineError('TASK_REQUEST_CONFLICT', '此请求 ID 已用于其他执行参数，请重新发起。');
            }
            const resolvedInputs = runtimeInputs !== undefined || task.inputs?.length
                ? resolveRuntimeInputs(task.inputs, runtimeInputs, 'manual')
                : undefined;
            if (row && canonicalRuntimeInputs(row.runtimeInputs) !== canonicalRuntimeInputs(resolvedInputs)) {
                throw new TaskEngineError('TASK_REQUEST_CONFLICT', '此请求 ID 已用于不同的运行参数，请重新发起。');
            }
            let run;
            let deduplicated = row?.runId !== undefined;
            if (row?.runId) {
                run = this.repo.requireOwnedRun(row.runId, sessionId);
            }
            else {
                if (!row) {
                    if (task.revision !== expectedRevision)
                        throw new TaskEngineError('TASK_REVISION_CONFLICT', '请刷新任务版本后重新执行。');
                    const at = this.now();
                    row = { ownerSessionId: sessionId, requestId, taskId, expectedRevision,
                        ...(resolvedInputs ? { runtimeInputs: resolvedInputs } : {}),
                        dispatchStatus: 'pending', dispatchAttempts: [], createdAt: at, updatedAt: at };
                    await this.repo.saveBoardRunRequest(row);
                }
                const started = await this.runs.start({
                    sessionId, taskId,
                    ...(resolvedInputs ? { runtimeInputs: resolvedInputs } : {}),
                    board: { requestId, expectedRevision }, source: 'board',
                });
                run = started.run;
                deduplicated = started.deduplicated;
                row = { ...row, runId: run.runId, updatedAt: this.now() };
                await this.repo.saveBoardRunRequest(row);
            }
            if (row.dispatchStatus === 'pending' && this.canContinue(run)) {
                row = await this.deliver(row, requestId);
            }
            return this.result(run, row, deduplicated);
        });
    }
    async retry(sessionId, taskId, runId, requestId) {
        return this.requests.runExclusive(sessionId, async () => {
            const run = this.repo.requireOwnedRun(runId, sessionId);
            if (run.taskId !== taskId)
                throw new TaskEngineError('TASK_RUN_NOT_FOUND', '该任务下不存在此运行。');
            const row = this.requestFor(run);
            if (!row)
                return this.result(run, undefined, true);
            if (!this.canRetry(row) || !this.canContinue(run) || row.dispatchAttempts.includes(requestId)) {
                return this.result(run, row, true);
            }
            const recorded = this.repo.findBoardDispatchAttempt(sessionId, requestId);
            if (recorded && recorded.runId !== runId) {
                throw new TaskEngineError('TASK_REQUEST_CONFLICT', '此请求 ID 已用于其他运行。');
            }
            return this.result(run, await this.deliver(row, requestId), false);
        });
    }
    requestFor(run) {
        if (!run.boardRequestId)
            return undefined;
        const row = this.repo.getBoardRunRequest(run.taskOwnerSessionId, run.boardRequestId);
        return row?.runId === run.runId ? row : undefined;
    }
    projection(run, row = this.requestFor(run)) {
        const status = row?.dispatchStatus === 'sending' ? 'unknown' : row?.dispatchStatus
            ?? (run.triggerType === 'schedule' ? 'unknown' : 'unavailable');
        const awaitingAgent = run.status === 'queued' && !this.runs.isQueueExpired(run, new Date(this.now()));
        return {
            status,
            awaitingAgent,
            canRetry: awaitingAgent && !!row && this.canRetry(row) && this.capabilities().autoDispatchAvailable
                && this.canContinue(run),
            manualPrompt: awaitingAgent ? boardExecutionPrompt(run.taskId, run.runId, run.runtimeInputs) : null,
        };
    }
    canContinue(run) {
        return run.status === 'queued' && !this.runs.isQueueExpired(run, new Date(this.now()))
            && this.repo.getTask(run.taskId)?.status === 'active';
    }
    canRetry(row) {
        return (row.dispatchStatus === 'pending' || row.dispatchStatus === 'rejected' || row.dispatchStatus === 'unavailable')
            && row.dispatchAttempts.length < 20;
    }
    result(run, row, deduplicated) {
        const latest = this.repo.getRun(run.runId) ?? run;
        return { taskId: latest.taskId, runId: latest.runId, status: latest.status, deduplicated,
            dispatch: this.projection(latest, row) };
    }
    async deliver(row, requestId) {
        if (!this.adapter || !this.capabilities().autoDispatchAvailable) {
            const unavailable = { ...row, dispatchStatus: 'unavailable', updatedAt: this.now() };
            await this.repo.saveBoardRunRequest(unavailable);
            return unavailable;
        }
        const runId = row.runId;
        const sending = { ...row, dispatchStatus: 'sending',
            dispatchAttempts: [...row.dispatchAttempts, requestId], updatedAt: this.now() };
        await this.repo.saveBoardRunRequest(sending);
        const input = { ownerSessionId: row.ownerSessionId, taskId: row.taskId, runId, requestId,
            message: boardExecutionPrompt(row.taskId, runId, row.runtimeInputs) };
        let result = { status: 'unknown' };
        let timer;
        try {
            const reported = await Promise.race([
                this.adapter.dispatch(input),
                new Promise(resolve => { timer = setTimeout(() => resolve({ status: 'unknown' }), 10_000); }),
            ]);
            if (['accepted', 'rejected', 'unknown', 'unavailable'].includes(reported.status))
                result = reported;
        }
        catch {
            // A throw or timeout cannot prove the host did not receive the message.
        }
        finally {
            clearTimeout(timer);
        }
        const receipt = { ...sending, dispatchStatus: result.status, updatedAt: this.now(),
            hostMessageId: result.status === 'accepted' && result.hostMessageId && /^[A-Za-z0-9_.:-]{1,256}$/.test(result.hostMessageId)
                ? result.hostMessageId : undefined };
        try {
            await this.repo.saveBoardRunRequest(receipt);
        }
        catch {
            // The persisted sending state is read as unknown and prohibits retries.
            this.recordDispatch(sending, 'unknown');
            return sending;
        }
        this.recordDispatch(receipt, receipt.dispatchStatus);
        return receipt;
    }
    recordDispatch(row, status) {
        this.audit.record({ name: 'task.run.dispatch', taskId: row.taskId, runId: row.runId,
            sessionId: row.ownerSessionId, source: 'board-dispatch', detail: status });
    }
}
