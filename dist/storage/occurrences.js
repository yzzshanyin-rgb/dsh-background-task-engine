import { TABLES, invalidProtection, idempotencyKeyOf, stepKey, } from '../domain/records.js';
import { isTerminalRun } from '../domain/state.js';
import { compareTimes, PREFIX, occurrenceIdentity, looksLikeTime, parseInstant } from '../utils/occurrence.js';
export const original = (r) => r.triggerType === 'schedule' && !r.resumesRunId;
export function identity(r) {
    return original(r) && r.scheduleId && r.occurrenceKey
        ? occurrenceIdentity(r.taskOwnerSessionId, r.taskId, r.scheduleId, r.occurrenceKey)
        : undefined;
}
// Missing steps are expected only after a confirmed, protected cascade began.
export function validPrune(run, task) {
    const cutoff = run.pruneCutoff;
    const end = run.finishedAt ?? run.updatedAt;
    if (!cutoff || !parseInstant(cutoff) || !original(run) || !isTerminalRun(run.status)
        || run.interruptionRepairPending || !task || task.taskId !== run.taskId
        || run.sessionId !== task.ownerSessionId || run.taskOwnerSessionId !== task.ownerSessionId
        || !run.scheduleId || !run.occurrenceKey || !parseInstant(run.occurrenceKey)
        || !parseInstant(end) || compareTimes(end, cutoff) >= 0 || compareTimes(run.occurrenceKey, cutoff) >= 0)
        return false;
    const ref = task.scheduleRef;
    if (ref?.scheduleId !== run.scheduleId)
        return task.retiredScheduleIds?.includes(run.scheduleId) === true;
    return !invalidProtection(ref) && !!ref.replayFloorAt && compareTimes(ref.replayFloorAt, cutoff) >= 0;
}
// Durable evidence is authoritative. Never infer a schedule ID by splitting a legacy key.
export function inspectOccurrences(domain) {
    const tasks = domain.table(TABLES.tasks);
    const runs = domain.table(TABLES.runs);
    const idem = domain.table(TABLES.idempotency);
    const steps = domain.table(TABLES.steps);
    const byKey = new Map(), conflicts = new Set(), frozen = new Set();
    const frozenRules = new Set();
    const unsafe = new Set(), unsafeRows = new Set();
    const issues = [];
    const counts = new Map(), badSteps = new Set();
    const orphanSteps = new Map();
    const raw = new Map();
    function flag(taskId, r, rowKey, exact) {
        const task = tasks.get(taskId);
        const owner = task?.ownerSessionId;
        const key = exact ?? (r && r.taskOwnerSessionId === owner ? identity(r) : undefined);
        if (r?.scheduleId &&
            r.taskOwnerSessionId === owner &&
            !parseInstant(r.occurrenceKey) &&
            looksLikeTime(r.occurrenceKey ?? '')) {
            // Ambiguous legacy timestamps may denote a valid instant in this rule.
            frozenRules.add(JSON.stringify([taskId, r.scheduleId]));
        }
        if (key)
            conflicts.add(key);
        else
            frozen.add(taskId);
        if (rowKey)
            unsafeRows.add(rowKey);
        if (r) {
            unsafe.add(r.runId);
            if (r.idempotencyKey)
                unsafeRows.add(idempotencyKeyOf(taskId, r.idempotencyKey));
        }
        issues.push({
            kind: 'idempotency-drift',
            severity: 'manual',
            detail: '定时触发身份或执行记录不一致，请人工核对。',
            ...(owner && (!r || (owner === r.taskOwnerSessionId && r.sessionId === owner))
                ? { taskId, ownerSessionId: owner }
                : {}),
        });
    }
    for (const [taskId, task] of tasks.entries()) {
        if (invalidProtection(task.scheduleRef))
            issues.push({
                kind: 'idempotency-drift', severity: 'manual', taskId, ownerSessionId: task.ownerSessionId,
                detail: '定时规则保护时间无效，已暂停该规则的新建与清理，请核对原始记录。',
            });
    }
    for (const [key, s] of steps.entries()) {
        const r = runs.get(s.runId);
        if (!r) {
            const bucket = orphanSteps.get(s.runId) ?? [];
            bucket.push(key);
            orphanSteps.set(s.runId, bucket);
        }
        if (key !== stepKey(s.runId, s.stepId) ||
            (r ? s.taskId !== r.taskId : s.status !== 'pending' || s.attempt !== 0 || s.startedAt || s.finishedAt))
            badSteps.add(s.runId);
        counts.set(s.runId, (counts.get(s.runId) ?? 0) + 1);
    }
    for (const [pk, r] of runs.entries()) {
        if (r.idempotencyKey)
            raw.set(idempotencyKeyOf(r.taskId, r.idempotencyKey), r);
        if (!original(r))
            continue;
        const id = identity(r);
        const task = tasks.get(r.taskId);
        const previous = id && byKey.get(id);
        if (previous) {
            flag(r.taskId, r);
            flag(r.taskId, runs.get(previous));
        }
        else if (id)
            byKey.set(id, r.runId);
        if (!id ||
            pk !== r.runId ||
            !task ||
            r.taskOwnerSessionId !== task.ownerSessionId ||
            r.sessionId !== task.ownerSessionId ||
            (r.idempotencyKey?.startsWith(PREFIX) && id !== r.idempotencyKey) ||
            (!parseInstant(r.occurrenceKey) && looksLikeTime(r.occurrenceKey ?? '')) ||
            !parseInstant(r.finishedAt ?? r.updatedAt) ||
            (r.pruneCutoff !== undefined && !validPrune(r, task)) ||
            badSteps.has(r.runId) ||
            (!r.pruneCutoff &&
                (counts.get(r.runId) !== r.templateSnapshot.steps.length ||
                    r.templateSnapshot.steps.some(s => !steps.get(stepKey(r.runId, s.stepId))))))
            flag(r.taskId, r);
    }
    for (const [pk, row] of idem.entries()) {
        const linked = row.runId ? runs.get(row.runId) : undefined;
        const keyed = raw.get(pk);
        const r = keyed && original(keyed) ? keyed : (linked ?? keyed);
        if (r && !original(r) && r.idempotencyKey === row.idempotencyKey && r.taskId === row.taskId)
            continue;
        if (!(r && original(r)) && !row.idempotencyKey.startsWith('schedule:'))
            continue;
        const owner = tasks.get(row.taskId)?.ownerSessionId;
        const malformed = pk !== idempotencyKeyOf(row.taskId, row.idempotencyKey) || owner !== row.ownerSessionId;
        if (r && !original(r)) {
            flag(row.taskId, undefined, pk);
        }
        else if (r) {
            if (malformed ||
                r.taskId !== row.taskId ||
                r.idempotencyKey !== row.idempotencyKey ||
                (row.runId && row.runId !== r.runId) ||
                (row.state === 'committed' && !row.runId)) {
                flag(r.taskId, r, pk);
                if (row.taskId !== r.taskId)
                    flag(row.taskId, undefined, pk);
            }
        }
        else {
            const orphan = row.runId && orphanSteps.get(row.runId);
            const clean = row.runId &&
                !badSteps.has(row.runId) &&
                (!orphan || orphan.every(k => steps.get(k)?.taskId === row.taskId));
            if (malformed || row.state !== 'reserved' || !clean || !row.idempotencyKey.startsWith(PREFIX)) {
                flag(row.taskId, undefined, pk, !malformed && row.idempotencyKey.startsWith(PREFIX) ? row.idempotencyKey : undefined);
            }
        }
    }
    return { byKey, conflicts, frozen, frozenRules, unsafe, unsafeRows, issues, orphanSteps };
}
