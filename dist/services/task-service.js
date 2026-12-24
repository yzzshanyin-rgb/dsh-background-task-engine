import { compareTimes, parseInstant, sameCanonicalOccurrence } from '../utils/occurrence.js';
/**
 * Task template service: create / list / get / update / archive and the
 * Schedule linkage (PRD 4.2, 5.1, FR-001, FR-002, FR-003).
 *
 * All persistence goes through Repository; all state changes are audited; every
 * entry point takes the caller SessionId and verifies ownership first.
 */
import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import { sanitizeMessage, TaskEngineError } from '../errors.js';
import { SCHEMA_VERSION, RETRY_POLICIES, DEFAULT_RETRY_POLICY, taskInputSpecSchema, } from '../domain/records.js';
import { newStepId, newTaskId } from '../utils/id.js';
import { nowIso } from '../utils/time.js';
import { truncateText } from '../utils/text.js';
import { compareDesc, decodeCursor, paginate } from '../utils/page.js';
import { KeyedMutex } from '../utils/mutex.js';
import { describeNextRun, describeTiming, scheduleTimingMetadata, toHostTiming } from './schedule-adapter.js';
export const taskStepInputSchema = z.object({
    stepId: z.string().min(4).max(64).optional(),
    retryPolicy: z.enum(RETRY_POLICIES).optional(),
    title: z.string().trim().min(1, '步骤标题不能为空').max(120),
    instruction: z.string().trim().min(1, '步骤 instruction 不能为空').max(8000),
    completionCriteria: z.string().trim().max(4000).optional(),
    required: z.boolean().optional(),
});
export function normalizeTaskTags(input) {
    const tags = new Map();
    for (const value of input) {
        const tag = value.trim();
        if (!tag)
            continue;
        if (tag.length > 20)
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '标签最多 20 个字符。');
        const key = tag.toLowerCase();
        if (!tags.has(key))
            tags.set(key, tag);
    }
    if (tags.size > 10)
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '每个任务最多 10 个标签。');
    return [...tags.values()];
}
export const MAX_RUNTIME_INPUTS = 5;
export const MAX_RUNTIME_INPUTS_BYTES = 6144;
export function normalizeTaskInputs(input) {
    if (!Array.isArray(input))
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', 'inputs 必须是数组。');
    if (input.length > MAX_RUNTIME_INPUTS) {
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `运行参数最多 ${MAX_RUNTIME_INPUTS} 个。`);
    }
    const seen = new Set();
    const result = [];
    for (const [index, raw] of input.entries()) {
        const parsed = taskInputSpecSchema.safeParse(raw);
        if (!parsed.success) {
            const issue = parsed.error.issues[0];
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `第 ${index + 1} 个运行参数无效：${issue?.path.join('.') || 'input'} ${issue?.message ?? ''}`.trim());
        }
        if (seen.has(parsed.data.key)) {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `运行参数名重复：${parsed.data.key}`);
        }
        seen.add(parsed.data.key);
        const spec = {
            key: parsed.data.key,
            label: parsed.data.label,
            required: parsed.data.required,
            ...(parsed.data.description ? { description: parsed.data.description } : {}),
            ...(parsed.data.defaultValue !== undefined && parsed.data.defaultValue !== '' ? { defaultValue: parsed.data.defaultValue } : {}),
        };
        result.push(spec);
    }
    return result;
}
export function missingScheduleInputDefaults(specs) {
    if (!specs?.length)
        return [];
    return specs
        .filter(spec => spec.required && (spec.defaultValue === undefined || spec.defaultValue.trim() === ''))
        .map(spec => spec.key);
}
export function canonicalRuntimeInputs(inputs) {
    if (!inputs)
        return '';
    const entries = Object.entries(inputs).sort(([a], [b]) => a.localeCompare(b));
    return entries.length ? JSON.stringify(Object.fromEntries(entries)) : '';
}
export function resolveRuntimeInputs(specs, provided, mode = 'manual') {
    const list = specs ?? [];
    const allowed = new Set(list.map(spec => spec.key));
    const source = mode === 'schedule' ? {} : (provided ?? {});
    for (const key of Object.keys(source)) {
        if (!allowed.has(key)) {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `未知的运行参数：${key}`);
        }
    }
    if (list.length === 0)
        return undefined;
    const resolved = {};
    for (const spec of list) {
        const raw = Object.hasOwn(source, spec.key) ? source[spec.key] : spec.defaultValue;
        if (raw !== undefined && typeof raw !== 'string') {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `运行参数 ${spec.key} 必须是文本。`);
        }
        if (raw !== undefined && raw.length > 1000) {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `运行参数 ${spec.key} 最多 1000 个字符。`);
        }
        const trimmed = raw?.trim() ?? '';
        if (spec.required && !trimmed) {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `缺少必填运行参数：${spec.label}（${spec.key}）`);
        }
        if (raw !== undefined && raw !== '')
            resolved[spec.key] = raw;
    }
    if (Object.keys(resolved).length === 0)
        return undefined;
    if (Buffer.byteLength(JSON.stringify(resolved), 'utf8') > MAX_RUNTIME_INPUTS_BYTES) {
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '运行参数总大小超过 6KB 限制。');
    }
    return resolved;
}
// Never evict a known but unpersisted receipt. Reserve room before host RPCs.
const MAX_PENDING_RECEIPTS = 256;
const MAX_REVIEW_GRANTS = 512;
export class TaskService {
    repo;
    config;
    audit;
    schedules;
    ledger;
    now;
    ownerLock;
    expireQueuedRuns;
    inFlightTests = new Set();
    reviews = new Map();
    unsavedTests = new Map();
    testState(test, runs) {
        const key = test.occurrenceKey;
        const matching = key
            ? runs.filter(r => !r.resumesRunId &&
                r.taskId === test.taskId &&
                r.scheduleId === test.scheduleId &&
                r.triggerType === 'schedule' &&
                r.taskOwnerSessionId === test.ownerSessionId &&
                sameCanonicalOccurrence(key, r.occurrenceKey))
            : [];
        const valid = parseInstant(test.deliveredAt) &&
            parseInstant(test.requestedAt) &&
            parseInstant(key) &&
            compareTimes(test.deliveredAt, test.requestedAt) >= 0;
        const conflict = matching.length > 1 ||
            (matching.length > 0 && !valid) ||
            matching.some(r => r.sessionId !== test.ownerSessionId) ||
            test.errorCode === 'RECEIPT_CONFLICT';
        const run = !conflict && valid ? (matching[0] ?? null) : null;
        const correlation = conflict ? 'conflict' : run ? 'matched' : key ? 'key_only' : 'unknown';
        const deadline = Date.parse(test.requestedAt) + 120000;
        const due = Date.parse(this.now()) >= deadline;
        const reviewState = this.inFlightTests.has(test.testId)
            ? due
                ? 'still_processing'
                : 'in_flight'
            : conflict
                ? 'conflict'
                : run
                    ? 'matched'
                    : test.requestStatus === 'rejected'
                        ? 'rejected'
                        : due || ['requesting', 'uncertain'].includes(test.requestStatus)
                            ? 'review'
                            : 'tracking';
        return {
            correlation,
            run,
            reviewState,
            reviewAfter: Number.isFinite(deadline) ? new Date(deadline).toISOString() : null,
        };
    }
    constructor(repo, config, audit, schedules, ledger, now = nowIso, ownerLock = new KeyedMutex(), expireQueuedRuns) {
        this.repo = repo;
        this.config = config;
        this.audit = audit;
        this.schedules = schedules;
        this.ledger = ledger;
        this.now = now;
        this.ownerLock = ownerLock;
        this.expireQueuedRuns = expireQueuedRuns;
    }
    // ---------------------------------------------------------------- create
    async create(input) {
        return this.ownerLock.runExclusive(input.sessionId, () => this.createTask(input));
    }
    async createTask(input) {
        const owner = input.sessionId;
        const tags = input.tags === undefined ? undefined : normalizeTaskTags(input.tags);
        const inputs = input.inputs === undefined ? undefined : normalizeTaskInputs(input.inputs);
        const request = input.requestId ? {
            requestId: input.requestId,
            fingerprint: createHash('sha256').update(JSON.stringify([
                input.title, input.description, input.steps, input.copyFromTaskId, tags,
                // Preserve existing creation fingerprints for the default (unstarred) case.
                ...(input.favorite ? [true] : []),
                ...(inputs?.length ? ['inputs', inputs] : []),
            ])).digest('hex'),
        } : undefined;
        if (request) {
            const existing = this.repo.listTasksByOwner(owner).find(task => task.boardCreation?.requestId === request.requestId);
            if (existing) {
                if (existing.boardCreation?.fingerprint !== request.fingerprint) {
                    throw new TaskEngineError('TASK_REQUEST_CONFLICT', '此请求已用于另一份任务。');
                }
                return existing;
            }
        }
        let source;
        if (input.copyFromTaskId) {
            source = this.repo.requireOwnedTask(input.copyFromTaskId, owner);
        }
        const rawSteps = input.steps && input.steps.length > 0 ? input.steps : source?.steps;
        if (!rawSteps || rawSteps.length === 0) {
            throw new TaskEngineError('TASK_INVALID_STEPS', '任务至少需要 1 个步骤');
        }
        const steps = this.normaliseSteps(rawSteps, undefined, rawSteps === source?.steps);
        const title = (input.title ?? (source ? `${source.title.slice(0, 75)} (副本)` : '')).trim();
        if (title.length < 2 || title.length > 80) {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '任务标题长度必须为 2–80 个字符');
        }
        const description = truncateText((input.description ?? source?.description ?? '').trim(), 2000) || undefined;
        const existing = this.repo.countUnarchivedTasks(owner);
        if (existing >= this.config.maxTasksPerOwner.get()) {
            throw new TaskEngineError('TASK_PERMISSION_DENIED', `当前会话可保留的未归档任务已达上限 ${this.config.maxTasksPerOwner.get()}，请先归档不再使用的任务`);
        }
        const stamp = this.now();
        const record = {
            taskId: newTaskId(),
            title,
            status: 'active',
            revision: 1,
            ownerSessionId: owner,
            steps,
            createdAt: stamp,
            updatedAt: stamp,
            schemaVersion: SCHEMA_VERSION,
            tags: tags ?? source?.tags,
            ...(inputs?.length ? { inputs } : source?.inputs?.length ? { inputs: source.inputs } : {}),
            ...(input.favorite ? { favorite: true } : {}),
            boardCreation: request,
        };
        if (description)
            record.description = description;
        const stored = await this.repo.insertTask(record);
        this.audit.record({
            name: 'task.created',
            taskId: stored.taskId,
            to: stored.status,
            sessionId: owner,
            source: source ? `copy:${source.taskId}` : 'task_create',
            detail: `steps=${stored.steps.length}`,
        });
        return stored;
    }
    normaliseSteps(rawSteps, existing, copying = false, authorEdit = false) {
        if (!Array.isArray(rawSteps)) {
            throw new TaskEngineError('TASK_INVALID_STEPS', 'steps 必须是数组');
        }
        if (rawSteps.length > this.config.maxStepsPerTask.get()) {
            throw new TaskEngineError('TASK_INVALID_STEPS', `步骤数量 ${rawSteps.length} 超过上限 ${this.config.maxStepsPerTask.get()}（V1.0 为线性任务，最多 10 步）`);
        }
        const parsed = [];
        for (const [index, candidate] of rawSteps.entries()) {
            const result = taskStepInputSchema.safeParse(candidate);
            if (!result.success) {
                const issue = result.error.issues[0];
                throw new TaskEngineError('TASK_INVALID_STEPS', `第 ${index + 1} 个步骤无效：${issue?.path.join('.') || 'step'} ${issue?.message ?? ''}`.trim());
            }
            parsed.push(result.data);
        }
        const seen = new Set();
        const steps = parsed.map((step, index) => {
            const sameDefinition = (candidate) => candidate.title === step.title
                && candidate.instruction === step.instruction && candidate.required === (step.required ?? candidate.required)
                && (candidate.completionCriteria ?? '') === (step.completionCriteria ?? candidate.completionCriteria ?? '');
            const prior = existing && (step.stepId !== undefined
                ? existing.find(candidate => candidate.stepId === step.stepId)
                : existing.find(candidate => !seen.has(candidate.stepId) && sameDefinition(candidate)
                    && candidate.required === (step.required !== false)
                    && (candidate.completionCriteria ?? '') === (step.completionCriteria ?? '')));
            if (existing && step.stepId !== undefined && (!prior || seen.has(step.stepId))) {
                throw new TaskEngineError('TASK_INVALID_STEPS', '步骤 ID 无效、重复或不属于此任务。');
            }
            if (!copying && (step.completionCriteria?.length ?? 0) > 2000 && prior?.completionCriteria !== step.completionCriteria) {
                throw new TaskEngineError('TASK_INVALID_STEPS', '新增或修改的完成条件最多 2,000 个字符。');
            }
            let stepId = prior?.stepId ?? newStepId();
            while (seen.has(stepId))
                stepId = newStepId();
            seen.add(stepId);
            let retryPolicy = step.retryPolicy ?? prior?.retryPolicy;
            if (existing && !authorEdit) {
                const previous = prior?.retryPolicy ?? DEFAULT_RETRY_POLICY;
                const minimum = previous === 'safe_retry' && prior && !sameDefinition(prior) ? DEFAULT_RETRY_POLICY : previous;
                const requested = retryPolicy ?? DEFAULT_RETRY_POLICY;
                retryPolicy = RETRY_POLICIES.indexOf(requested) < RETRY_POLICIES.indexOf(minimum) ? minimum : retryPolicy;
            }
            const definition = {
                ...prior,
                stepId,
                title: step.title,
                instruction: step.instruction,
                order: index + 1,
                required: step.required ?? prior?.required ?? true,
                retryPolicy,
            };
            if (step.completionCriteria)
                definition.completionCriteria = step.completionCriteria;
            else if (step.completionCriteria === '' || !prior)
                delete definition.completionCriteria;
            return definition;
        });
        if (steps.length === 0) {
            throw new TaskEngineError('TASK_INVALID_STEPS', '任务至少需要 1 个步骤');
        }
        return steps;
    }
    // ------------------------------------------------------------------ list
    list(input, board = false) {
        const owner = input.sessionId;
        const query = input.query?.trim().toLowerCase();
        const requiredTags = [...new Set([...(input.tags ?? []), input.tag ?? '']
                .map(tag => tag.trim().toLowerCase()).filter(Boolean))];
        const filtered = this.repo
            .listTasksByOwner(owner)
            .filter((task) => (input.status ? task.status === input.status : true))
            .filter((task) => {
            if (!query)
                return true;
            return (task.title.toLowerCase().includes(query) ||
                (task.description ?? '').toLowerCase().includes(query) ||
                task.tags?.some(tag => tag.toLowerCase().includes(query)) ||
                task.taskId === input.query?.trim());
        })
            .filter(task => input.favorite === undefined || Boolean(task.favorite) === input.favorite)
            .filter(task => requiredTags.every(key => task.tags?.some(tag => tag.toLowerCase() === key)))
            .filter(task => !board || !input.schedule || (input.schedule === 'any' ? !!task.scheduleRef
            : input.schedule === 'none' ? !task.scheduleRef : task.scheduleRef?.state === input.schedule));
        const needRunsForSort = board && (input.runStatus !== undefined || input.sort === 'last-run');
        const candidateRuns = needRunsForSort ? this.latestBoardRuns(owner, filtered.map(task => ({
            taskId: task.taskId, scheduleId: task.scheduleRef?.scheduleId,
        }))) : undefined;
        const rows = input.runStatus && candidateRuns ? filtered.filter(task => {
            const run = candidateRuns.get(task.taskId)?.lastRun;
            return input.runStatus === 'none' ? !run : run?.status === input.runStatus;
        }) : filtered;
        const now = new Date(this.now());
        const sort = board ? input.sort ?? 'updated' : 'updated';
        const ascending = sort === 'name' || sort === 'next';
        const key = (task) => {
            switch (sort) {
                case 'name': return task.title.normalize('NFKC').toLowerCase();
                case 'created': return task.createdAt;
                case 'last-run': return candidateRuns?.get(task.taskId)?.lastRun?.startedAt ?? '';
                case 'next': {
                    const ref = task.scheduleRef;
                    const at = ref?.state === 'active' ? describeNextRun(ref.timing, now, ref.nextRunAt) : undefined;
                    return at && Date.parse(at) > now.getTime() ? at : '~';
                }
                default: return board ? (task.favorite ? '1/' : '0/') + task.updatedAt : task.updatedAt;
            }
        };
        // Calculate potentially expensive calendar estimates once per task.
        const keys = sort === 'next' ? new Map(rows.map(task => [task.taskId, key(task)])) : undefined;
        const keyOf = (task) => keys?.get(task.taskId) ?? key(task);
        const compare = ascending
            ? (a, aId, b, bId) => a === b ? compareDesc(a, aId, b, bId) : compareDesc(b, aId, a, bId)
            : compareDesc;
        rows.sort((a, b) => board ? compare(keyOf(a), a.taskId, keyOf(b), b.taskId)
            : compareDesc(a.updatedAt, a.taskId, b.updatedAt, b.taskId));
        const page = paginate(rows, { limit: input.limit ?? 20, cursor: decodeCursor(input.cursor),
            tsOf: board ? keyOf : task => task.updatedAt, idOf: task => task.taskId, compare: ascending ? compare : undefined });
        const results = candidateRuns ?? this.latestBoardRuns(owner, page.items.map(task => ({
            taskId: task.taskId, scheduleId: board ? task.scheduleRef?.scheduleId : undefined,
        })), board);
        const items = page.items.map(task => {
            const result = results.get(task.taskId);
            const summary = this.toSummaryRow(task, result?.lastRun ?? undefined);
            if (board && result)
                summary.board = { ref: task.scheduleRef, lastRun: result.lastRun,
                    latestScheduled: result.latestScheduled, latestSuccess: result.latestSuccess };
            return summary;
        });
        return page.nextCursor ? { items, nextCursor: page.nextCursor } : { items };
    }
    toSummaryRow(task, run) {
        return {
            taskId: task.taskId,
            title: task.title,
            status: task.status,
            revision: task.revision,
            stepCount: task.steps.length,
            description: task.description,
            favorite: task.favorite ?? false,
            tags: task.tags ?? [],
            ...(task.inputs?.length ? { inputs: task.inputs } : {}),
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
            schedule: task.scheduleRef
                ? {
                    scheduleId: task.scheduleRef.scheduleId,
                    state: task.scheduleRef.state,
                    timing: describeTiming(task.scheduleRef.timing, task.scheduleRef.timingKind),
                }
                : null,
            lastRun: run ? { runId: run.runId, status: run.status, startedAt: run.startedAt } : null,
        };
    }
    // ------------------------------------------------------------------- get
    get(owner, taskId, options = {}) {
        const task = this.repo.requireOwnedTask(taskId, owner);
        const recentRuns = options.includeRuns === false ? [] : this.repo.listRunsByTask(taskId)
            .sort((a, b) => compareDesc(a.startedAt, a.runId, b.startedAt, b.runId))
            .slice(0, 5);
        return { task, recentRuns };
    }
    // ---------------------------------------------------------------- update
    async update(input) {
        return this.ownerLock.runExclusive(input.sessionId, () => this.updateTask(input));
    }
    async updateTask(input) {
        const task = this.repo.requireOwnedTask(input.taskId, input.sessionId);
        if (task.status === 'archived') {
            throw new TaskEngineError('TASK_PERMISSION_DENIED', '任务已归档，只能查看历史，不能修改');
        }
        if (task.revision !== input.expectedRevision) {
            throw new TaskEngineError('TASK_REVISION_CONFLICT', `revision 冲突：期望 ${input.expectedRevision}，当前 ${task.revision}；请先 task_get 获取最新 revision`, { details: { expectedRevision: input.expectedRevision, actualRevision: task.revision } });
        }
        if (input.expectedStatus && task.status !== input.expectedStatus) {
            throw new TaskEngineError('TASK_REVISION_CONFLICT', '任务当前状态不支持该操作。');
        }
        let steps;
        if (input.steps)
            steps = this.normaliseSteps(input.steps, task.steps, false, input.source === 'board');
        const tags = input.tags === undefined ? undefined : normalizeTaskTags(input.tags);
        const inputs = input.inputs === undefined ? undefined : normalizeTaskInputs(input.inputs);
        const title = input.title?.trim();
        if (title !== undefined && (title.length < 2 || title.length > 80)) {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '任务标题长度必须为 2–80 个字符');
        }
        const description = input.description !== undefined ? truncateText(input.description.trim(), 2000) : undefined;
        const effectiveInputs = inputs !== undefined ? inputs : task.inputs;
        const effectiveStatus = input.status ?? task.status;
        const effectiveScheduleState = task.scheduleRef?.state;
        if (effectiveStatus === 'active' && effectiveScheduleState === 'active') {
            const missingDefaults = missingScheduleInputDefaults(effectiveInputs);
            if (missingDefaults.length > 0 && (inputs !== undefined || input.status === 'active')) {
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `任务已关联启用的定时规则，以下必填运行参数需要默认值：${missingDefaults.join(', ')}`);
            }
        }
        const ref = task.scheduleRef;
        const status = input.status;
        const changeSchedule = status !== undefined && status !== task.status
            && ref !== undefined && ref.state !== 'unlinked' && ref.state !== status;
        const persist = (scheduleOperationAt) => this.repo.mutateTask(input.taskId, input.expectedRevision, (current) => {
            const next = {
                ...current,
                revision: current.revision + 1,
                updatedAt: this.now(),
            };
            if (title !== undefined)
                next.title = title;
            if (description !== undefined) {
                if (description)
                    next.description = description;
                else
                    delete next.description;
            }
            if (steps)
                next.steps = steps;
            if (tags !== undefined)
                next.tags = tags;
            if (inputs !== undefined) {
                if (inputs.length > 0)
                    next.inputs = inputs;
                else
                    delete next.inputs;
            }
            if (input.favorite !== undefined)
                next.favorite = input.favorite;
            if (status)
                next.status = status;
            const resumedTaskWithActiveSchedule = !changeSchedule
                && task.status === 'paused' && status === 'active'
                && ref !== undefined && ref.state === 'active';
            if (changeSchedule) {
                next.scheduleRef = { ...ref, state: status, updatedAt: next.updatedAt,
                    ...(status === 'active' && scheduleOperationAt ? { acceptOccurrencesFrom: scheduleOperationAt } : {}) };
            }
            else if (resumedTaskWithActiveSchedule) {
                next.scheduleRef = { ...ref, acceptOccurrencesFrom: next.updatedAt, updatedAt: next.updatedAt };
            }
            return next;
        });
        const updated = changeSchedule
            ? (await this.ledger.run({ action: status === 'paused' ? 'pause' : 'resume', task, sessionId: input.sessionId, scheduleId: ref.scheduleId, taskStatus: status }, async (op) => {
                await this.schedules.update({ scheduleId: ref.scheduleId, patch: { active: status === 'active' }, sessionId: input.sessionId });
                return persist(op.createdAt);
            })).result
            : await persist();
        this.audit.record({
            name: 'task.updated',
            taskId: updated.taskId,
            from: String(task.revision),
            to: String(updated.revision),
            sessionId: input.sessionId,
            source: 'task_update',
            detail: [title !== undefined ? 'title' : '', steps ? 'steps' : '', tags !== undefined ? 'tags' : '',
                input.favorite !== undefined ? 'favorite' : '', input.status ? `status=${input.status}` : '']
                .filter(Boolean)
                .join(','),
        });
        return updated;
    }
    async patchScheduleRef(taskId, scheduleId, mutate) {
        try {
            await this.repo.mutateTask(taskId, undefined, (current) => {
                if (current.scheduleRef?.scheduleId !== scheduleId)
                    throw new TaskEngineError("TASK_REVISION_CONFLICT", "规则已变更");
                return { ...current, scheduleRef: mutate({ ...current.scheduleRef }), revision: current.revision };
            });
        }
        catch {
            /* diagnostics-only patch: never mask the original operation result */
        }
    }
    // --------------------------------------------------------------- archive
    async archive(input) {
        return this.ownerLock.runExclusive(input.sessionId, () => this.archiveTask(input));
    }
    async archiveTask(input) {
        const task = this.repo.requireOwnedTask(input.taskId, input.sessionId);
        if (task.status === 'archived')
            return task;
        if (task.revision !== input.expectedRevision) {
            throw new TaskEngineError('TASK_REVISION_CONFLICT', `revision 冲突：期望 ${input.expectedRevision}，当前 ${task.revision}`, { details: { expectedRevision: input.expectedRevision, actualRevision: task.revision } });
        }
        await this.expireQueuedRuns?.(input.sessionId);
        const active = this.repo.listActiveRunsByTask(task.taskId);
        if (active.length > 0) {
            throw new TaskEngineError('TASK_ALREADY_RUNNING', `任务仍有活动运行 ${active[0].runId}，请先结束运行再归档`, { relatedRunId: active[0].runId });
        }
        const ref = task.scheduleRef;
        const persist = () => this.repo.mutateTask(input.taskId, input.expectedRevision, (current) => {
            const next = { ...current, status: 'archived', revision: current.revision + 1 };
            delete next.scheduleRef;
            return next;
        });
        const archived = ref && ref.state !== 'unlinked'
            ? (await this.ledger.run({ action: 'delete', task, sessionId: input.sessionId, scheduleId: ref.scheduleId, taskStatus: 'archived' }, async () => {
                await this.schedules.remove(ref.scheduleId, input.sessionId);
                return persist();
            })).result
            : await persist();
        this.audit.record({
            name: 'task.archived',
            taskId: archived.taskId,
            from: task.status,
            to: 'archived',
            sessionId: input.sessionId,
            source: 'task_archive',
            detail: ref ? `unlinked=${ref.scheduleId}` : undefined,
        });
        return archived;
    }
    // ------------------------------------------------------- schedule linkage
    checkScheduleRevision(input) {
        const task = this.repo.requireOwnedTask(input.taskId, input.sessionId);
        if (input.expectedRevision !== undefined && task.revision !== input.expectedRevision) {
            throw new TaskEngineError('TASK_REVISION_CONFLICT', '定时操作的任务版本已变化，请刷新后重试。');
        }
        if (input.expectedRevision !== undefined && task.status === 'archived') {
            throw new TaskEngineError('TASK_PERMISSION_DENIED', '任务已归档，不能修改定时规则。');
        }
        return task;
    }
    async scheduleCreate(input) {
        return this.ownerLock.runExclusive(input.sessionId, () => this.createSchedule(input));
    }
    async createSchedule(input) {
        const task = this.checkScheduleRevision(input);
        if (task.status === 'archived') {
            throw new TaskEngineError('TASK_PERMISSION_DENIED', '任务已归档，不能创建定时规则');
        }
        if (task.scheduleRef) {
            throw new TaskEngineError('TASK_SCHEDULE_FAILED', `任务已有定时规则 ${task.scheduleRef.scheduleId}；请使用 action="update" 修改或 action="delete" 后重建`);
        }
        const missingDefaults = missingScheduleInputDefaults(task.inputs);
        if (missingDefaults.length > 0) {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `定时任务无法交互填写参数，请先为必填参数设置默认值：${missingDefaults.join(', ')}`);
        }
        const hasUnsettledCreate = this.repo.listScheduleOps(task.taskId)
            .some((op) => op.action === 'create' && op.status !== 'succeeded' && (op.reconciledAt === undefined || op.status === 'failed_needs_user'));
        if (hasUnsettledCreate && await this.schedules.hasTaskHint(task.taskId, task.ownerSessionId)) {
            throw new TaskEngineError('TASK_SCHEDULE_FAILED', '宿主已有与任务相关的规则，请用 task_schedule 的 status 读取操作 ID，核对宿主规则后调用 reconcile。');
        }
        const { result } = await this.ledger.run({ action: 'create', task, sessionId: input.sessionId, timing: input.timing }, async (op) => {
            const now = new Date(op.createdAt);
            const created = await this.schedules.create({
                taskId: task.taskId,
                taskTitle: task.title,
                timing: input.timing,
                sessionId: input.sessionId,
                now,
            });
            const stamp = this.now();
            const timing = toHostTiming(input.timing, now);
            const ref = {
                scheduleId: created.scheduleId,
                timingKind: input.timing.kind,
                timing,
                ...scheduleTimingMetadata(timing, created.entry.scheduledAt),
                state: 'active',
                title: `后台任务 · ${task.title}`.slice(0, 120),
                createdAt: stamp,
                updatedAt: stamp,
            };
            const updated = await this.repo.mutateTask(task.taskId, undefined, (current) => ({
                ...current,
                scheduleRef: ref,
                revision: current.revision + 1,
            }));
            return { ...updated, scheduleId: created.scheduleId };
        });
        this.audit.record({
            name: 'task.schedule.changed',
            taskId: task.taskId,
            from: 'none',
            to: 'active',
            sessionId: input.sessionId,
            source: 'task_schedule:create',
            detail: `scheduleId=${result.scheduleId}`,
        });
        return result;
    }
    async scheduleUpdate(input) {
        return this.ownerLock.runExclusive(input.sessionId, () => this.updateSchedule(input));
    }
    async updateSchedule(input) {
        const task = this.checkScheduleRevision(input);
        const ref = task.scheduleRef;
        if (!ref)
            throw new TaskEngineError('TASK_SCHEDULE_FAILED', '任务尚未关联定时规则，请先 action="create"');
        if (task.status === 'archived')
            throw new TaskEngineError('TASK_PERMISSION_DENIED', '任务已归档，不能修改定时规则');
        const { result: updated } = await this.ledger.run({ action: 'update', task, sessionId: input.sessionId, scheduleId: ref.scheduleId, timing: input.timing }, async (op) => {
            const now = new Date(op.createdAt);
            let live;
            try {
                live = await this.schedules.update({ scheduleId: ref.scheduleId, patch: { timing: input.timing }, sessionId: input.sessionId, now });
            }
            catch (error) {
                await this.patchScheduleRef(task.taskId, ref.scheduleId, (current) => ({
                    ...current,
                    lastError: sanitizeMessage(error instanceof Error ? error.message : String(error), 500),
                }));
                throw error;
            }
            return this.repo.mutateTask(task.taskId, task.revision, (current) => {
                const timing = toHostTiming(input.timing, now);
                const nextRef = {
                    ...ref,
                    timingKind: input.timing.kind,
                    timing,
                    ...scheduleTimingMetadata(timing, live.scheduledAt),
                    updatedAt: this.now(),
                };
                delete nextRef.lastError;
                return { ...current, scheduleRef: nextRef, revision: current.revision + 1 };
            });
        });
        this.audit.record({
            name: 'task.schedule.changed',
            taskId: task.taskId,
            from: ref.timingKind,
            to: input.timing.kind,
            sessionId: input.sessionId,
            source: 'task_schedule:update',
            detail: `scheduleId=${ref.scheduleId}`,
        });
        return updated;
    }
    async scheduleSetActive(input) {
        return this.ownerLock.runExclusive(input.sessionId, () => this.setScheduleActive(input));
    }
    async setScheduleActive(input) {
        const task = this.checkScheduleRevision(input);
        const ref = task.scheduleRef;
        if (!ref)
            throw new TaskEngineError('TASK_SCHEDULE_FAILED', '任务尚未关联定时规则');
        if (input.active) {
            const missingDefaults = missingScheduleInputDefaults(task.inputs);
            if (missingDefaults.length > 0) {
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `启用定时前，请先为必填运行参数设置默认值：${missingDefaults.join(', ')}`);
            }
        }
        const targetState = input.active ? 'active' : 'paused';
        if (ref.state === targetState) {
            const live = await this.schedules.view(ref.scheduleId);
            if (live?.status === targetState)
                return { task, changed: false };
        }
        const { result: updated } = await this.ledger.run({ action: input.active ? 'resume' : 'pause', task, sessionId: input.sessionId, scheduleId: ref.scheduleId }, async (op) => {
            await this.schedules.update({ scheduleId: ref.scheduleId, patch: { active: input.active }, sessionId: input.sessionId });
            return this.repo.mutateTask(task.taskId, task.revision, (current) => ({
                ...current,
                scheduleRef: { ...ref, state: targetState, updatedAt: this.now(),
                    ...(input.active && ref.state !== 'active' ? { acceptOccurrencesFrom: op.createdAt } : {}) },
                revision: current.revision + 1,
            }));
        });
        this.audit.record({
            name: 'task.schedule.changed',
            taskId: task.taskId,
            from: ref.state,
            to: targetState,
            sessionId: input.sessionId,
            source: 'task_schedule:setActive',
            detail: `scheduleId=${ref.scheduleId}`,
        });
        return { task: updated, changed: true };
    }
    async scheduleDelete(input) {
        return this.ownerLock.runExclusive(input.sessionId, () => this.deleteSchedule(input));
    }
    async deleteSchedule(input) {
        const task = this.checkScheduleRevision(input);
        const ref = task.scheduleRef;
        if (!ref)
            throw new TaskEngineError('TASK_SCHEDULE_FAILED', '任务没有关联的定时规则');
        const { result } = await this.ledger.run({ action: 'delete', task, sessionId: input.sessionId, scheduleId: ref.scheduleId }, async () => {
            const removed = await this.schedules.remove(ref.scheduleId, input.sessionId);
            const updated = await this.repo.mutateTask(task.taskId, undefined, (current) => {
                const next = { ...current, revision: current.revision + 1,
                    retiredScheduleIds: this.repo.retiredIdsAfterDelete(current, ref.scheduleId) };
                delete next.scheduleRef;
                return next;
            });
            return { task: updated, alreadyGone: removed.alreadyGone };
        });
        this.audit.record({
            name: 'task.schedule.changed',
            taskId: task.taskId,
            from: ref.state,
            to: 'deleted',
            sessionId: input.sessionId,
            source: 'task_schedule:delete',
            detail: `scheduleId=${ref.scheduleId}`,
        });
        return result;
    }
    /**
     * Journal rows for one task, newest last.
     *
     * A row that never left pending/processing/reconciling is exactly the
     * evidence the PRD asks us to keep when the host and local record disagree.
     */
    scheduleOperations(sessionId, taskId) {
        const task = this.repo.requireOwnedTask(taskId, sessionId);
        return this.repo.listScheduleOps(task.taskId);
    }
    async retryScheduleOperation(input) {
        return this.ledger.retry(input);
    }
    /** Settle journals left behind by a previous boot; safe to call repeatedly. */
    async reconcileSchedules() {
        return this.ledger.reconcile();
    }
    async scheduleStatus(input) {
        const task = this.repo.requireOwnedTask(input.taskId, input.sessionId);
        const ref = task.scheduleRef ?? null;
        if (!ref || !this.schedules.available)
            return { ref, live: null, available: this.schedules.available };
        const entry = await this.schedules.view(ref.scheduleId).catch(() => undefined);
        return {
            ref,
            live: entry
                ? { status: entry.status, scheduledAt: entry.scheduledAt, title: entry.title }
                : null,
            available: true,
        };
    }
    latestBoardRuns(sessionId, tasks, includeResults = true) {
        const results = new Map(tasks.map(task => [task.taskId, {
                scheduleId: task.scheduleId, lastRun: null, latestScheduled: null, latestSuccess: null,
            }]));
        for (const run of this.repo.listRunsByOwner(sessionId)) {
            const result = results.get(run.taskId);
            if (!result)
                continue;
            if (!result.lastRun || compareDesc(run.startedAt, run.runId, result.lastRun.startedAt, result.lastRun.runId) < 0) {
                result.lastRun = run;
            }
            if (!includeResults)
                continue;
            if (run.status === 'succeeded' && (!result.latestSuccess
                || compareDesc(run.finishedAt ?? run.startedAt, run.runId, result.latestSuccess.finishedAt ?? result.latestSuccess.startedAt, result.latestSuccess.runId) < 0)) {
                result.latestSuccess = run;
            }
            if (result.scheduleId && run.scheduleId === result.scheduleId && run.triggerType === 'schedule' && !run.resumesRunId
                && (!result.latestScheduled || compareDesc(run.startedAt, run.runId, result.latestScheduled.startedAt, result.latestScheduled.runId) < 0)) {
                result.latestScheduled = run;
            }
        }
        return results;
    }
    latestScheduledRun(sessionId, taskId, scheduleId, occurrenceKey) {
        if (occurrenceKey === '')
            return null;
        return this.repo.listRunIndexByTask(taskId, { limit: Infinity }).rows
            .map(row => this.repo.getRun(row.runId))
            .find(run => run?.taskOwnerSessionId === sessionId && run.triggerType === 'schedule'
            && run.scheduleId === scheduleId && !run.resumesRunId
            && (occurrenceKey === undefined || sameCanonicalOccurrence(run.occurrenceKey, occurrenceKey))) ?? null;
    }
    async boardSchedule(sessionId, task) {
        const ref = task.scheduleRef;
        if (!ref)
            return null;
        let hostStatus = 'unavailable';
        let live;
        if (this.schedules.available) {
            hostStatus = 'unverified';
            try {
                const entry = await this.schedules.view(ref.scheduleId);
                if (!entry)
                    hostStatus = 'missing';
                else if (entry.target?.kind === 'session' &&
                    entry.target.sessionId === sessionId &&
                    entry.status &&
                    ['active', 'paused', 'ended'].includes(entry.status)) {
                    live = entry;
                    hostStatus = entry.status;
                }
            }
            catch {
                /* An RPC failure is not proof of deletion. */
            }
        }
        const now = new Date(this.now());
        const hostNext = live?.status === 'active' ? (live.nextRunAt ?? live.scheduledAt) : undefined;
        const predicted = describeNextRun(ref.timing, now, ref.nextRunAt);
        const future = (time) => time !== undefined && Date.parse(time) > now.getTime();
        const next = ref.state === 'active' && live?.status !== 'paused' && live?.status !== 'ended'
            ? future(hostNext)
                ? hostNext
                : future(predicted)
                    ? predicted
                    : undefined
            : undefined;
        const test = this.repo
            .scheduleTestRows(task.taskId, ref.scheduleId)
            .find(item => !item.reusesTestId && item.ownerSessionId === sessionId);
        const ownsTarget = live?.target?.kind === 'session' && live.target.sessionId === sessionId;
        const receipt = ownsTarget ? live?.lastDelivery : undefined;
        const validReceipt = receipt?.targetSessionId === sessionId &&
            parseInstant(receipt.scheduledAt) &&
            parseInstant(receipt.deliveredAt)
            ? receipt
            : undefined;
        // Conflicting historical rows may be deliberately absent from the derived index.
        const originals = this.repo
            .listRunsByTask(task.taskId)
            .filter(r => r.taskOwnerSessionId === sessionId &&
            r.triggerType === 'schedule' &&
            r.scheduleId === ref.scheduleId &&
            !r.resumesRunId)
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId));
        const latestScheduledRun = originals.find(r => r.sessionId === sessionId) ?? null;
        const matches = validReceipt
            ? originals.filter(r => sameCanonicalOccurrence(r.occurrenceKey, validReceipt.scheduledAt))
            : [];
        const conflict = matches.length > 1 || matches.some(r => r.sessionId !== sessionId);
        const delivered = conflict ? null : (matches[0] ?? null);
        const reviewAfter = validReceipt && new Date(Date.parse(validReceipt.deliveredAt) + 120000).toISOString();
        const latestDelivery = validReceipt
            ? {
                scheduledAt: validReceipt.scheduledAt,
                deliveredAt: validReceipt.deliveredAt,
                run: delivered,
                correlation: conflict ? 'conflict' : delivered ? 'matched' : 'key_only',
                reviewAfter,
                reviewState: conflict
                    ? 'conflict'
                    : delivered
                        ? 'matched'
                        : Date.parse(reviewAfter) <= now.getTime()
                            ? 'review'
                            : 'tracking',
            }
            : null;
        const canTest = task.status === 'active' && ref.state === 'active' && live?.status === 'active' && ownsTarget;
        return {
            scheduleId: ref.scheduleId,
            state: ref.state,
            timingKind: ref.timingKind,
            timing: ref.timing,
            nextRunAt: next ?? null,
            nextRunSource: next === undefined ? null : next === hostNext ? 'host' : 'estimated',
            hostStatus,
            hostScheduledAt: live?.scheduledAt ?? null,
            lastError: ref.lastError ?? null,
            canTest,
            pastDue: ref.timingKind === 'at' && predicted !== undefined && Date.parse(predicted) <= now.getTime(),
            latestScheduledRun,
            latestDelivery,
            latestTest: test
                ? {
                    testId: test.testId,
                    requestStatus: test.requestStatus,
                    requestedAt: test.requestedAt,
                    dismissedAt: test.dismissedAt ?? null,
                    ...this.testState(test, originals),
                    deliveredAt: test.deliveredAt ?? null,
                    trackUntil: new Date(Date.parse(test.requestedAt) + 120_000).toISOString(),
                    canCorrelate: test.occurrenceKey !== undefined,
                    errorCode: test.errorCode ?? null,
                }
                : null,
        };
    }
    async reviewScheduleTest(input) {
        const check = () => {
            const task = this.checkScheduleRevision(input);
            const test = this.repo.scheduleTestRows(task.taskId, input.scheduleId).find(t => !t.reusesTestId);
            if (task.scheduleRef?.scheduleId !== input.scheduleId ||
                !test ||
                test.testId !== input.previousTestId ||
                test.ownerSessionId !== input.sessionId ||
                this.inFlightTests.has(test.testId)) {
                throw new TaskEngineError('TASK_REVISION_CONFLICT', '请求仍在处理或规则已变化，请刷新。');
            }
            return { task, test };
        };
        if (input.dismiss) {
            return this.ownerLock.runExclusive(input.sessionId, async () => {
                const { test } = check();
                const state = this.testState(test, this.repo.listRunsByTask(input.taskId));
                if (test.requestStatus === 'requesting' || state.reviewState !== 'review') {
                    throw new TaskEngineError('TASK_REVISION_CONFLICT', '请先核对试触发状态。');
                }
                if (!test.dismissedAt)
                    await this.repo.saveScheduleTest({ ...test, dismissedAt: this.now() });
                this.reviews.delete(test.testId);
                return { testId: test.testId, dismissed: true };
            });
        }
        const before = await this.ownerLock.runExclusive(input.sessionId, async () => check());
        const board = await this.boardSchedule(input.sessionId, before.task);
        return this.ownerLock.runExclusive(input.sessionId, async () => {
            let { test } = check();
            if (test.requestStatus !== before.test.requestStatus || test.dismissedAt !== before.test.dismissedAt)
                throw new TaskEngineError('TASK_REVISION_CONFLICT', '试触发记录已变化。');
            if (test.requestStatus === 'requesting') {
                // Only the response of this specific RPC can establish ownership of a receipt.
                test = this.unsavedTests.get(test.testId) ?? { ...test, requestStatus: 'uncertain' };
                await this.repo.saveScheduleTest(test);
                this.unsavedTests.delete(test.testId);
            }
            const state = this.testState(test, this.repo.listRunsByTask(input.taskId));
            const now = Date.parse(this.now());
            for (const [id, r] of this.reviews)
                if (r.expires <= now)
                    this.reviews.delete(id);
            this.reviews.delete(test.testId);
            const reviewToken = board?.canTest &&
                state.reviewState === 'review' &&
                state.reviewAfter &&
                now >= Date.parse(state.reviewAfter) &&
                !state.run &&
                state.correlation !== 'conflict'
                ? randomUUID()
                : null;
            if (reviewToken && this.reviews.size >= MAX_REVIEW_GRANTS) {
                this.reviews.delete(this.reviews.keys().next().value);
            }
            if (reviewToken)
                this.reviews.set(test.testId, {
                    token: reviewToken,
                    expires: now + 300000,
                    sessionId: input.sessionId,
                    revision: input.expectedRevision,
                });
            return {
                testId: test.testId,
                requestStatus: test.requestStatus,
                reviewToken,
                reviewState: state.reviewState,
                runId: state.run?.runId ?? null,
            };
        });
    }
    async testSchedule(input) {
        // Reserve under the same lock as rule changes. Release before invoking the
        // host, which can deliver into a tool that needs the same owner lock.
        const reservation = await this.ownerLock.runExclusive(input.sessionId, async () => {
            const task = this.repo.requireOwnedTask(input.taskId, input.sessionId);
            const tests = this.repo
                .scheduleTestRows(task.taskId, input.scheduleId)
                .filter(t => t.ownerSessionId === input.sessionId);
            const existing = tests.find(test => test.requestId === input.requestId);
            if (existing)
                return {
                    test: tests.find(test => test.testId === existing.reusesTestId) ?? existing,
                    created: false,
                };
            if (task.revision !== input.expectedRevision || task.scheduleRef?.scheduleId !== input.scheduleId) {
                throw new TaskEngineError('TASK_REVISION_CONFLICT', '定时规则已变化，请刷新后重新确认。');
            }
            const board = await this.boardSchedule(input.sessionId, task);
            if (!input.confirmed || !board?.canTest) {
                throw new TaskEngineError('TASK_PERMISSION_DENIED', '请确认试触发，并核对宿主规则、状态和目标会话。');
            }
            const testId = task.taskId + '/' + input.scheduleId + '/' + input.requestId;
            const previous = board.latestTest;
            if (previous) {
                const elapsed = Date.parse(this.now()) >= Date.parse(previous.trackUntil);
                const finished = previous.run !== null && !['queued', 'running', 'blocked'].includes(previous.run.status);
                const grant = this.reviews.get(previous.testId);
                const reconciled = elapsed &&
                    input.previousTestId === previous.testId &&
                    previous.reviewState === 'review' &&
                    previous.requestStatus !== 'requesting' &&
                    !previous.run &&
                    grant &&
                    grant.token === input.reviewToken &&
                    grant.sessionId === input.sessionId &&
                    grant.revision === task.revision &&
                    grant.expires > Date.parse(this.now());
                if (input.previousTestId && !reconciled)
                    throw new TaskEngineError('TASK_REVISION_CONFLICT', '请重新核对试触发。');
                if (this.inFlightTests.has(previous.testId) ||
                    previous.correlation === 'conflict' ||
                    (!finished && !reconciled && previous.requestStatus !== 'rejected')) {
                    const test = tests.find(item => item.testId === previous.testId);
                    await this.repo.saveScheduleTest({
                        ...test,
                        testId,
                        requestId: input.requestId,
                        reusesTestId: test.testId,
                    });
                    return { test, created: false };
                }
            }
            if (!previous && input.previousTestId)
                throw new TaskEngineError('TASK_REVISION_CONFLICT', '核验已失效。');
            const test = {
                testId,
                taskId: task.taskId,
                ownerSessionId: input.sessionId,
                scheduleId: input.scheduleId,
                requestId: input.requestId,
                requestedAt: previous && Date.parse(previous.requestedAt) >= Date.parse(this.now())
                    ? new Date(Date.parse(previous.requestedAt) + 1).toISOString()
                    : this.now(),
                requestStatus: 'requesting',
            };
            if (this.inFlightTests.size + this.unsavedTests.size >= MAX_PENDING_RECEIPTS) {
                throw new TaskEngineError('TASK_STORAGE_ERROR', '待保存回执过多，请先核对已有试触发。', { retryable: false });
            }
            this.inFlightTests.add(testId);
            try {
                await this.repo.saveScheduleTest(test);
                if (previous)
                    this.reviews.delete(previous.testId);
            }
            catch (error) {
                this.inFlightTests.delete(testId);
                throw error;
            }
            return { test, created: true };
        });
        const { test } = reservation;
        if (!reservation.created)
            return test;
        try {
            let updated;
            try {
                const result = await this.scheduleRunNow(input);
                const duplicate = result.occurrenceKey &&
                    this.repo
                        .scheduleTestRows(test.taskId, test.scheduleId)
                        .some(t => !t.reusesTestId &&
                        t.testId !== test.testId &&
                        sameCanonicalOccurrence(t.occurrenceKey, result.occurrenceKey));
                const valid = parseInstant(result.occurrenceKey) &&
                    parseInstant(result.deliveredAt) &&
                    compareTimes(result.deliveredAt, test.requestedAt) >= 0;
                updated = {
                    ...test,
                    requestStatus: result.rejected ? 'rejected' : result.pending ? 'pending' : 'accepted',
                    ...(duplicate || (result.occurrenceKey && !valid)
                        ? { errorCode: 'RECEIPT_CONFLICT' }
                        : valid
                            ? { occurrenceKey: result.occurrenceKey, deliveredAt: result.deliveredAt }
                            : {}),
                };
            }
            catch (error) {
                updated = {
                    ...test,
                    requestStatus: 'uncertain',
                    errorCode: error instanceof TaskEngineError ? error.code : 'TASK_SCHEDULE_FAILED',
                };
            }
            await this.ownerLock.runExclusive(input.sessionId, async () => {
                const current = this.repo.scheduleTests.get(test.testId);
                if (current?.requestStatus !== 'requesting' || current.ownerSessionId !== input.sessionId)
                    return;
                try {
                    await this.repo.saveScheduleTest(updated);
                }
                catch (error) {
                    this.unsavedTests.set(test.testId, updated);
                    // A failed acknowledgement can still have committed the receipt.
                    if (this.repo.scheduleTests.get(test.testId)?.requestStatus === updated.requestStatus) {
                        this.unsavedTests.delete(test.testId);
                    }
                    throw error;
                }
            });
            return updated;
        }
        finally {
            this.inFlightTests.delete(test.testId);
        }
    }
    async scheduleRunNow(input) {
        const task = this.repo.requireOwnedTask(input.taskId, input.sessionId);
        const ref = task.scheduleRef;
        if (!ref)
            throw new TaskEngineError('TASK_SCHEDULE_FAILED', '任务没有关联的定时规则；可直接使用 task_run 手动执行');
        if (input.scheduleId !== undefined && (ref.scheduleId !== input.scheduleId || ref.state !== 'active' || task.status !== 'active')) {
            throw new TaskEngineError('TASK_REVISION_CONFLICT', '定时规则已变化。');
        }
        const result = await this.schedules.runNow(ref.scheduleId, input.scheduleId === undefined ? undefined : input.sessionId);
        this.audit.record({
            name: 'task.schedule.changed',
            taskId: task.taskId,
            to: result.pending ? 'run-pending' : 'run-requested',
            sessionId: input.sessionId,
            source: 'task_schedule:run_now',
            detail: `scheduleId=${ref.scheduleId}`,
        });
        return result;
    }
}
