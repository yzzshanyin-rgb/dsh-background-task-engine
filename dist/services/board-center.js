import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { RUN_STATUSES, taskInputSpecSchema } from '../domain/records.js';
import { sanitizeMessage, TaskEngineError, toErrorPayload } from '../errors.js';
import { compareDesc, decodeCursor, paginate } from '../utils/page.js';
import { previewSchedule, toHostTiming } from './schedule-adapter.js';
import { normalizeTaskTags, taskStepInputSchema } from './task-service.js';
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const revision = z.number().int().positive();
const id = z.string().trim().min(4).max(64);
const requestId = z.string().regex(/^[A-Za-z0-9_-]{8,100}$/);
const tags = z.array(z.string().max(160)).max(50);
const taskInputs = z.array(taskInputSpecSchema).max(5);
const taskFields = z.object({
    title: z.string().trim().min(2).max(80),
    description: z.string().trim().max(2000).optional(),
    steps: z.array(taskStepInputSchema).min(1).max(10),
    tags: tags.optional(),
    inputs: taskInputs.optional(),
});
const creation = taskFields.extend({ requestId });
const update = taskFields.partial().extend({ expectedRevision: revision });
const batch = z.object({
    action: z.enum(['pause', 'resume', 'archive', 'set-tags', 'add-tags', 'remove-tags']),
    tags: tags.optional(),
    confirmed: z.boolean().optional(),
    items: z.array(z.object({ taskId: id, expectedRevision: revision })).min(1).max(50),
});
const importItemSchema = z.object({
    title: z.string().trim().min(2).max(80),
    description: z.string().trim().max(2000).optional(),
    steps: z.array(taskStepInputSchema).min(1).max(10),
    tags: tags.optional(),
    inputs: taskInputs.optional(),
});
const zone = z.string().trim().min(1).max(64).optional();
const timings = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('at'), at: z.iso.datetime({ offset: true }) }),
    z.object({ kind: z.literal('every'), everySeconds: z.number().int().min(60).max(2592000) }),
    z.object({ kind: z.literal('rrule'), rrule: z.string().max(1000) }),
    z.object({ kind: z.literal('cron'), expression: z.string().trim().max(200), timeZone: zone }),
    z.object({ kind: z.literal('daily'), hour: z.number().int().min(0).max(23), minute: z.number().int().min(0).max(59), timeZone: zone }),
    z.object({ kind: z.literal('weekly'), dayOfWeek: z.number().int().min(0).max(6),
        hour: z.number().int().min(0).max(23), minute: z.number().int().min(0).max(59), timeZone: zone }),
]);
function input(schema, value) {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `请检查字段 ${issue?.path.join('.') || 'form'}：${issue?.message ?? ''}`);
    }
    return parsed.data;
}
export function createBoardTask(engine, sessionId, body) {
    return engine.taskService.create({ sessionId, ...input(creation, body) });
}
export async function importBoardTasks(engine, sessionId, body) {
    const raw = body && typeof body === 'object' ? body : {};
    const list = Array.isArray(raw.tasks) ? raw.tasks : null;
    if (!list || list.length === 0) {
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请提供至少 1 条待导入的任务模板。');
    }
    if (list.length > 20) {
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '单次最多导入 20 条任务模板。');
    }
    const items = [];
    for (let index = 0; index < list.length; index += 1) {
        const entry = list[index];
        const parsed = importItemSchema.safeParse(entry);
        const fallbackTitle = entry && typeof entry === 'object' && typeof entry.title === 'string'
            ? String(entry.title).slice(0, 80) : `#${index + 1}`;
        if (!parsed.success) {
            const issue = parsed.error.issues[0];
            items.push({
                index,
                title: fallbackTitle,
                success: false,
                error: { code: 'TASK_INVALID_ARGUMENTS', message: `字段 ${issue?.path.join('.') || 'task'}：${issue?.message ?? '格式无效'}` },
            });
            continue;
        }
        try {
            // Strip stepIds on import so every imported task gets fresh independent step IDs.
            const cleanSteps = parsed.data.steps.map(({ stepId: _stepId, ...rest }) => rest);
            const created = await engine.taskService.create({
                sessionId,
                title: parsed.data.title,
                description: parsed.data.description,
                tags: parsed.data.tags,
                inputs: parsed.data.inputs,
                steps: cleanSteps,
            });
            items.push({ index, title: created.title, success: true, taskId: created.taskId, revision: created.revision });
        }
        catch (error) {
            items.push({ index, title: parsed.data.title, success: false, error: toErrorPayload(error) });
        }
    }
    return { items };
}
export async function editBoardTask(engine, sessionId, taskId, action, body) {
    if (action === 'copy-task') {
        return engine.taskService.create({ sessionId, copyFromTaskId: taskId, requestId: input(requestId, body.requestId) });
    }
    if (action === 'set-tags') {
        return engine.taskService.update({ sessionId, taskId,
            ...input(z.object({ expectedRevision: revision, tags }), body) });
    }
    if (action === 'set-favorite') {
        return engine.taskService.update({ sessionId, taskId,
            ...input(z.object({ expectedRevision: revision, favorite: z.boolean() }), body) });
    }
    return engine.taskService.update({ sessionId, taskId, ...input(update, body), source: 'board' });
}
function visibleSnapshot(engine, sessionId, taskId) {
    const task = engine.repository.getTask(taskId);
    return task?.ownerSessionId === sessionId
        ? { revision: task.revision, status: task.status, tags: task.tags ?? [] }
        : null;
}
export async function batchStatus(engine, sessionId, body) {
    const ids = input(z.array(id).min(1).max(50), body.taskIds);
    if (new Set(ids).size !== ids.length)
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '任务 ID 重复。');
    const pending = new Set(engine.repository
        .listScheduleOps()
        .filter(op => op.ownerSessionId === sessionId && !['succeeded', 'failed'].includes(op.status) && !op.reconciledAt)
        .map(op => op.taskId));
    return {
        items: ids.map(taskId => {
            const current = visibleSnapshot(engine, sessionId, taskId);
            return { taskId, current, scheduleReviewRequired: !!current && pending.has(taskId) };
        }),
    };
}
export async function applyBatch(engine, sessionId, value) {
    const request = input(batch, value);
    if (new Set(request.items.map(item => item.taskId)).size !== request.items.length) {
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '批量操作包含重复任务。');
    }
    if (request.action === 'archive' && request.confirmed !== true) {
        throw new TaskEngineError('TASK_PERMISSION_DENIED', '请确认归档选中的任务。');
    }
    const isTagOp = request.action === 'set-tags' || request.action === 'add-tags' || request.action === 'remove-tags';
    const rawBatchTags = isTagOp ? normalizeTaskTags(input(tags, request.tags)) : undefined;
    if (request.action === 'set-tags' && (!rawBatchTags || rawBatchTags.length === 0) && !request.confirmed) {
        throw new TaskEngineError('TASK_PERMISSION_DENIED', '请确认清空标签。');
    }
    if ((request.action === 'add-tags' || request.action === 'remove-tags') && (!rawBatchTags || rawBatchTags.length === 0)) {
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请至少填写 1 个标签。');
    }
    const items = [];
    for (const item of request.items) {
        try {
            const args = { ...item, sessionId };
            let nextTags = request.action === 'set-tags' ? rawBatchTags : undefined;
            if (request.action === 'add-tags' || request.action === 'remove-tags') {
                const existing = engine.repository.requireOwnedTask(item.taskId, sessionId);
                const currentTags = existing.tags ?? [];
                if (request.action === 'add-tags') {
                    nextTags = normalizeTaskTags([...currentTags, ...rawBatchTags]);
                }
                else {
                    const removeKeys = new Set(rawBatchTags.map(tag => tag.toLowerCase()));
                    nextTags = currentTags.filter(tag => !removeKeys.has(tag.toLowerCase()));
                }
            }
            const task = request.action === 'archive'
                ? await engine.taskService.archive(args)
                : await engine.taskService.update({
                    ...args,
                    tags: nextTags,
                    status: request.action === 'pause' ? 'paused' : request.action === 'resume' ? 'active' : undefined,
                    expectedStatus: request.action === 'pause' ? 'active' : request.action === 'resume' ? 'paused' : undefined,
                });
            items.push({ taskId: task.taskId, success: true, revision: task.revision, status: task.status });
        }
        catch (error) {
            const payload = toErrorPayload(error);
            const current = payload.code === 'TASK_REVISION_CONFLICT' ? visibleSnapshot(engine, sessionId, item.taskId) : null;
            items.push({ taskId: item.taskId, success: false, error: payload, ...(current ? { current } : {}) });
        }
    }
    return { items };
}
function validatedTiming(value) {
    const timing = input(timings, value);
    if (timing.kind === 'rrule' &&
        (!/^DTSTART(?:;[^:\r\n]+)?:\d{8}T\d{6}Z?\s*$/im.test(timing.rrule) ||
            !/^RRULE:(?:[A-Z]+=[^;\r\n]+;)*FREQ=(?:SECONDLY|MINUTELY|HOURLY|DAILY|WEEKLY|MONTHLY|YEARLY)(?:;[A-Z]+=[^;\r\n]+)*\s*$/im.test(timing.rrule))) {
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请填写有效的 DTSTART 和 RRULE。');
    }
    return timing;
}
export function previewDraft(timing, count) {
    return previewSchedule(validatedTiming(timing), new Date(), input(z.number().int().min(1).max(3).default(3), count));
}
export async function configureBoardSchedule(engine, sessionId, taskId, body) {
    const operation = input(z.enum(['preview', 'create', 'update', 'pause', 'resume', 'delete']), body.operation);
    const expectedRevision = input(revision, body.expectedRevision);
    const args = { sessionId, taskId, expectedRevision };
    if (operation === 'pause' || operation === 'resume') {
        const { task } = await engine.taskService.scheduleSetActive({ ...args, active: operation === 'resume' });
        return { taskId, revision: task.revision, scheduleId: task.scheduleRef?.scheduleId ?? null };
    }
    if (operation === 'delete') {
        if (body.confirmed !== true)
            throw new TaskEngineError('TASK_PERMISSION_DENIED', '请确认删除定时计划。');
        const { task } = await engine.taskService.scheduleDelete(args);
        return { taskId, revision: task.revision, scheduleId: null };
    }
    const timing = validatedTiming(body.timing);
    const now = new Date();
    if (operation === 'preview') {
        const { task } = engine.taskService.get(sessionId, taskId, { includeRuns: false });
        if (task.revision !== expectedRevision)
            throw new TaskEngineError('TASK_REVISION_CONFLICT', '任务已变化，请刷新。');
        return previewSchedule(timing, now, input(z.number().int().min(1).max(3).default(1), body.count));
    }
    toHostTiming(timing, now);
    const task = operation === 'create'
        ? await engine.taskService.scheduleCreate({ ...args, timing })
        : await engine.taskService.scheduleUpdate({ ...args, timing });
    return { taskId, revision: task.revision, scheduleId: task.scheduleRef?.scheduleId ?? null };
}
function calendar(zone, now) {
    let date;
    try {
        date = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
    }
    catch {
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '需要有效的 IANA 时区。');
    }
    const today = date.format(now);
    return (value) => Boolean(value && Number.isFinite(Date.parse(value)) && date.format(new Date(value)) === today);
}
export function computeTaskHealth(runs) {
    const sample = runs.slice(0, 20);
    const terminal = sample.filter(run => run.status === 'succeeded' || run.status === 'failed' || run.status === 'interrupted');
    const succeeded = terminal.filter(run => run.status === 'succeeded').length;
    let consecutiveFailures = 0;
    for (const run of terminal) {
        if (run.status === 'failed' || run.status === 'interrupted')
            consecutiveFailures += 1;
        else
            break;
    }
    const durations = sample
        .filter(run => run.claimedAt && run.finishedAt)
        .map(run => Math.max(0, Date.parse(run.finishedAt) - Date.parse(run.claimedAt)))
        .filter(ms => Number.isFinite(ms));
    const avgExecutionMs = durations.length > 0
        ? Math.round(durations.reduce((sum, ms) => sum + ms, 0) / durations.length)
        : null;
    return {
        sampleCount: sample.length,
        terminalCount: terminal.length,
        successRate: terminal.length > 0 ? Math.round((succeeded / terminal.length) * 100) : null,
        avgExecutionMs,
        consecutiveFailures,
    };
}
export function boardOverview(engine, sessionId, timeZone, now = new Date(), summaryOnly = false) {
    const runs = engine.repository.listRunsByOwner(sessionId);
    const hasActiveRuns = runs.some(run => engine.runService.isLiveRun(run, now));
    const attention = boardAttention(engine, sessionId, 1, undefined, runs).total;
    const running = runs.filter(run => run.status === 'running').length;
    const queued = runs.filter(run => run.status === 'queued' && !engine.runService.isQueueExpired(run, now)).length;
    if (summaryOnly) {
        return {
            counts: { running, queued, attention },
            timeZone,
            hasActiveRuns,
            boardRefreshSeconds: engine.config.boardRefreshSeconds.get(),
        };
    }
    const today = calendar(timeZone, now);
    const tasks = engine.repository.listTasksByOwner(sessionId);
    const counts = {
        running,
        queued,
        attention,
        succeeded: runs.filter(run => run.status === 'succeeded' && today(run.finishedAt)).length,
        failed: runs.filter(run => run.status === 'failed' && today(run.finishedAt)).length,
        enabledTasks: tasks.filter(task => task.status === 'active').length,
        schedules: tasks.filter(task => task.scheduleRef && task.scheduleRef.state !== 'unlinked').length,
    };
    return { counts, timeZone, hasActiveRuns, boardRefreshSeconds: engine.config.boardRefreshSeconds.get() };
}
export function boardRuns(engine, sessionId, params, limit, now = new Date()) {
    const taskId = params.get('taskId');
    const related = params.get('relatedRunId');
    if (taskId)
        engine.repository.requireOwnedTask(taskId, sessionId);
    if (related)
        engine.repository.requireOwnedRun(related, sessionId);
    const status = params.get('status');
    if (status && !RUN_STATUSES.some(value => value === status))
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '未知运行状态。');
    const trigger = params.get('trigger');
    if (trigger && trigger !== 'manual' && trigger !== 'schedule')
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '未知触发来源。');
    const from = params.get('from') ? Date.parse(params.get('from')) : -Infinity;
    const to = params.get('to') ? Date.parse(params.get('to')) : Infinity;
    if (Number.isNaN(from) || Number.isNaN(to) || from >= to)
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '日期范围无效。');
    const today = params.get('day') === 'today' ? calendar(params.get('timeZone') ?? 'UTC', now) : undefined;
    const rows = engine.repository.listRunsByOwner(sessionId).filter(run => {
        const started = Date.parse(run.startedAt);
        return (!taskId || run.taskId === taskId) && (!status || run.status === status) && (!trigger || run.triggerType === trigger)
            && (!related || run.runId === related || run.resumesRunId === related)
            && (params.get('current') !== '1' || !engine.runService.isQueueExpired(run, now))
            && started >= from && started < to && (!today || today(run.finishedAt));
    });
    rows.sort((a, b) => compareDesc(a.startedAt, a.runId, b.startedAt, b.runId));
    const page = paginate(rows, { limit, cursor: decodeCursor(params.get('cursor') ?? undefined),
        tsOf: run => run.startedAt, idOf: run => run.runId });
    return {
        items: page.items.map(run => ({ runId: run.runId, taskId: run.taskId, title: run.templateSnapshot.title,
            startedAt: run.startedAt, finishedAt: run.finishedAt ?? null, status: run.status, taskRevision: run.taskRevision,
            triggerType: run.triggerType, resumesRunId: run.resumesRunId ?? null, progress: run.progress })),
        total: rows.length, nextCursor: page.nextCursor ?? null,
        hasActiveRuns: rows.some(run => engine.runService.isLiveRun(run, now)),
        boardRefreshSeconds: engine.config.boardRefreshSeconds.get(),
    };
}
export function boardAttention(engine, sessionId, limit, cursor, runs = engine.repository.listRunsByOwner(sessionId)) {
    const common = engine.runService.attentionPage(sessionId, Infinity, undefined, runs);
    const items = common.items.map(item => ({
        ...item, itemId: item.runId, detail: item.detail ? sanitizeMessage(item.detail) : null,
        priority: ['confirmation', 'blocked'].includes(item.reason) ? 4 : ['suspected_stale', 'timeout'].includes(item.reason) ? 3 : 2,
    }));
    const seen = new Set(items.map(item => item.runId));
    const classifyQueue = (run) => {
        if (engine.runService.isQueueExpired(run, new Date()))
            return 'claim_expired';
        return engine.executionDispatch.projection(run).status === 'unknown' && run.boardRequestId ? 'dispatch_unknown' : 'queued';
    };
    for (const run of runs) {
        if (run.status !== 'queued' || seen.has(run.runId))
            continue;
        const reason = classifyQueue(run);
        items.push({ itemId: run.runId, runId: run.runId, taskId: run.taskId, title: run.templateSnapshot.title,
            reason, status: run.status, enteredAt: run.updatedAt, detail: null, primaryAction: 'view-run',
            priority: reason === 'queued' ? 1 : 3 });
    }
    const latest = new Map();
    for (const [, test] of engine.repository.scheduleTests.entries()) {
        if (test.ownerSessionId !== sessionId || test.reusesTestId)
            continue;
        const task = engine.repository.getTask(test.taskId);
        if (task?.ownerSessionId !== sessionId || task.scheduleRef?.scheduleId !== test.scheduleId)
            continue;
        const old = latest.get(task.taskId);
        if (!old ||
            old.requestedAt < test.requestedAt ||
            (old.requestedAt === test.requestedAt && old.testId < test.testId))
            latest.set(task.taskId, test);
    }
    if (latest.size) {
        const byTask = new Map();
        for (const run of runs) {
            if (!latest.has(run.taskId))
                continue;
            const bucket = byTask.get(run.taskId) ?? [];
            bucket.push(run);
            byTask.set(run.taskId, bucket);
        }
        for (const test of latest.values()) {
            const state = engine.taskService.testState(test, byTask.get(test.taskId) ?? []);
            if (test.dismissedAt && state.reviewState === 'review')
                continue;
            if (!['review', 'conflict'].includes(state.reviewState))
                continue;
            items.push({
                itemId: test.testId,
                runId: null,
                taskId: test.taskId,
                title: engine.repository.requireTask(test.taskId).title,
                reason: 'schedule_test_review',
                status: test.requestStatus,
                enteredAt: test.requestedAt,
                detail: null,
                primaryAction: 'view-task',
                priority: 4,
            });
        }
    }
    const needsReview = new Set();
    for (const op of engine.repository.listScheduleOps().sort((a, b) => compareDesc(a.updatedAt, a.operationId, b.updatedAt, b.operationId))) {
        if (op.ownerSessionId !== sessionId || !['reconciling', 'failed_needs_user'].includes(op.status) || needsReview.has(op.taskId))
            continue;
        const task = engine.repository.getTask(op.taskId);
        if (task?.ownerSessionId !== sessionId)
            continue;
        needsReview.add(op.taskId);
        items.push({ itemId: op.operationId, runId: null, taskId: task.taskId, title: task.title, reason: 'schedule_review',
            status: op.status, enteredAt: op.updatedAt, detail: op.lastError ? sanitizeMessage(op.lastError) : null,
            primaryAction: 'view-task', priority: 4 });
    }
    const integrity = engine.integrityForSession(sessionId);
    if (integrity && !integrity.ok)
        items.push({ itemId: 'integrity', runId: null, taskId: null, title: '',
            reason: 'integrity', status: 'issues', enteredAt: engine.repository.readMetaState()?.lastRecoveryScanAt ?? '',
            detail: null, primaryAction: 'diagnostics', priority: 5 });
    const key = (item) => item.priority + '/' + item.enteredAt;
    items.sort((a, b) => compareDesc(key(a), a.itemId, key(b), b.itemId));
    const page = paginate(items, { limit, cursor: decodeCursor(cursor), tsOf: key, idOf: item => item.itemId });
    return { items: page.items.map(({ priority: _priority, ...item }) => item), total: items.length,
        nextCursor: page.nextCursor ?? null, hasActiveRuns: common.hasActiveRuns, boardRefreshSeconds: engine.config.boardRefreshSeconds.get() };
}
export async function boardDiagnostics(engine, sessionId) {
    const data = await engine.diagnosticsFor(sessionId);
    return {
        pluginVersion: pkg.version, hostVersion: null, schemaVersion: data.schemaVersion, instanceId: engine.instanceId,
        storageAvailable: data.storageAvailable, taskCount: data.taskCount, runCount: data.runCount,
        activeRunCount: data.activeRunCount, suspectedRunCount: data.staleRunsSuspected,
        lastRecoveryScanAt: data.lastRecoveryScanAt ?? null, lastPruneAt: data.lastPruneAt ?? null,
        integrityStatus: data.integrityStatus,
        integrity: data.integrity ? {
            ...data.integrity, totalIssues: data.integrity.issues.length,
            issues: data.integrity.issues.slice(0, 50).map(issue => ({ ...issue, detail: sanitizeMessage(issue.detail, 400) })),
        } : null,
        unsettledScheduleOps: data.unsettledScheduleOps, needsUserScheduleOps: data.needsUserScheduleOps,
        errorCode: data.storageAvailable ? null : engine.startupError?.code ?? null,
        capabilities: { scheduleAvailable: data.scheduleAvailable, ...engine.executionCapabilities() },
    };
}
