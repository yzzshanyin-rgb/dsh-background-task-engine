/**
 * task_schedule: manage the link between a task template and a native DSH
 * Schedule entry (PRD FR-002, 14.3).
 *
 * The plugin owns the reference, the host owns the rule. When `ctx.schedule` is
 * not mounted this tool returns TASK_SCHEDULE_UNAVAILABLE while manual runs keep
 * working (PRD FR-012).
 */
import { z } from 'zod';
import { previewDraft } from '../services/board-center.js';
import { TaskEngineError } from '../errors.js';
import { buildTool, out, renderGeneric, taskView, TASK_FIELDS, isFailure } from './shared.js';
import { oneLine } from '../utils/text.js';
const TIMING_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        kind: {
            type: 'string',
            enum: ['at', 'every', 'rrule', 'cron', 'daily', 'weekly'],
            description: '定时类型：at 一次性时间点；every 固定间隔；rrule 重复规则；cron 5 段表达式；daily 每天；weekly 每周。',
        },
        at: { type: 'string', description: 'kind=at 时必填：RFC3339 时间，例如 2026-12-01T09:00:00+08:00。' },
        everySeconds: { type: 'integer', description: 'kind=every 时必填：间隔秒数（60–2592000，宿主下限 60 秒）。' },
        rrule: { type: 'string', description: 'kind=rrule 时必填：DTSTART 行 + RRULE 行，用换行分隔。' },
        expression: { type: 'string', description: 'kind=cron 时必填：5 段 Cron，例如 "0 9 * * 1-5"。' },
        timeZone: { type: 'string', description: 'IANA 时区，默认 Asia/Shanghai。' },
        hour: { type: 'integer', description: 'kind=daily/weekly 时使用：0–23。' },
        minute: { type: 'integer', description: 'kind=daily/weekly 时使用：0–59。' },
        dayOfWeek: { type: 'integer', description: 'kind=weekly 时使用：0=周日 … 6=周六。' },
    },
    required: ['kind'],
};
const timingSchema = z.object({
    kind: z.enum(['at', 'every', 'rrule', 'cron', 'daily', 'weekly']),
    at: z.string().trim().max(64).optional(),
    everySeconds: z.number().int().min(60).max(2_592_000).optional(),
    rrule: z.string().max(1000).optional(),
    expression: z.string().trim().max(200).optional(),
    timeZone: z.string().trim().max(64).optional(),
    hour: z.number().int().min(0).max(23).optional(),
    minute: z.number().int().min(0).max(59).optional(),
    dayOfWeek: z.number().int().min(0).max(6).optional(),
});
function toTiming(input) {
    const kind = String(input.kind);
    switch (kind) {
        case 'at':
            return { kind: 'at', at: String(input.at ?? '') };
        case 'every':
            return { kind: 'every', everySeconds: Number(input.everySeconds ?? 0) };
        case 'rrule':
            return { kind: 'rrule', rrule: String(input.rrule ?? '') };
        case 'cron':
            return {
                kind: 'cron',
                expression: String(input.expression ?? ''),
                ...(input.timeZone ? { timeZone: String(input.timeZone) } : {}),
            };
        case 'daily':
            return {
                kind: 'daily',
                hour: Number(input.hour ?? 0),
                minute: Number(input.minute ?? 0),
                ...(input.timeZone ? { timeZone: String(input.timeZone) } : {}),
            };
        case 'weekly':
            return {
                kind: 'weekly',
                dayOfWeek: Number(input.dayOfWeek ?? 0),
                hour: Number(input.hour ?? 0),
                minute: Number(input.minute ?? 0),
                ...(input.timeZone ? { timeZone: String(input.timeZone) } : {}),
            };
        default:
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `不支持的 timing.kind: ${kind}`);
    }
}
const scheduleActions = ['preview', 'create', 'update', 'pause', 'resume', 'delete', 'run_now', 'status', 'reconcile'];
export function createScheduleTool(engine) {
    return buildTool({
        name: 'task_schedule',
        description: 'preview 在本地估算最多三次触发时间，不创建计划，不触发执行。可以传 timing 或 scheduleRule，也可仅传 taskId 预览原规则。'
            + '管理任务模板与 DSH 原生定时规则的关联：create 创建并关联、update 修改规则、pause / resume 暂停恢复、delete 解除关联、run_now 立即运行一次、status 查看宿主状态与待核对操作、reconcile 在用户核对规则后重试对账。'
            + '插件只保存 scheduleId 引用，不复制 Cron 状态；Schedule 不可用时返回 TASK_SCHEDULE_UNAVAILABLE，手动 task_run 仍可正常使用。',
        parameters: {
            taskId: { type: 'string', description: '任务 ID。仅预览新规则时可以省略。' },
            count: { type: 'integer', description: '仅 preview 使用，1 到 3，默认 3。' },
            action: {
                type: 'string',
                enum: [...scheduleActions],
                description: '要执行的操作。',
            },
            timing: TIMING_SCHEMA,
            operationId: { type: 'string', description: 'reconcile 使用 status 返回的待核对操作 ID。' },
            expectedRevision: { type: 'integer', description: 'reconcile 使用 status 返回的当前任务版本。' },
            confirmed: { type: 'boolean', description: '用户在宿主核对规则并确认后，reconcile 才传 true。' },
            scheduleRule: {
                type: 'string',
                description: '可选：直接给出重复规则的简写，等价于 timing.kind=rrule 的 rrule 字段。',
            },
        },
        args: z.object({
            taskId: z.string().trim().min(4).max(64).optional(),
            count: z.number().int().min(1).max(3).optional(),
            action: z.enum(scheduleActions),
            operationId: z.string().trim().min(4).max(64).optional(),
            expectedRevision: z.number().int().positive().optional(),
            confirmed: z.boolean().optional(),
            timing: timingSchema.optional(),
            scheduleRule: z.string().trim().max(1000).optional(),
        }),
        output: out({
            ...TASK_FIELDS,
            scheduleState: { type: 'string' },
            asOf: { type: 'string' },
            occurrences: { type: 'array', items: { type: 'object', properties: {
                        atUtc: { type: 'string' }, ruleZone: { type: 'string' }, source: { type: 'string' },
                    } } },
            warnings: { type: 'array', items: { type: 'string' } },
            nextRunAt: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            unavailableReason: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            action: { type: 'string' },
            scheduleId: { type: 'string' },
            scheduleAvailable: { type: 'boolean' },
            liveStatus: { type: 'string' },
            nextOccurrence: { type: 'string' },
            note: { type: 'string' },
            operationId: { type: 'string' },
            operationStatus: { type: 'string' },
            pendingOperations: { type: 'array', items: { type: 'object', properties: {
                        operationId: { type: 'string' }, action: { type: 'string' }, status: { type: 'string' },
                    } } },
        }),
        render: (args, value) => {
            const record = value;
            if (isFailure(value))
                return renderGeneric(args, value);
            if (record.action === 'preview') {
                const lines = ['预计触发时间（本地估算，以宿主为准）'];
                const warnings = record.warnings;
                if (warnings.includes('schedule_paused'))
                    lines.unshift('当前定时规则已暂停，以下仅为启用后的估算时间。');
                if (warnings.includes('schedule_unlinked'))
                    lines.unshift('当前规则已解除关联，以下时间仅供参考。');
                for (const t of record.occurrences) {
                    const local = new Intl.DateTimeFormat('zh-CN', {
                        timeZone: t.ruleZone, dateStyle: 'short', timeStyle: 'long',
                    }).format(new Date(t.atUtc));
                    lines.push(t.ruleZone + ' · ' + local + ' · ' + t.atUtc);
                }
                const notes = {
                    past_due_at: '一次性时间已过。', unsupported_rrule: '复杂规则无法在本地估算，请核对宿主。',
                    search_limit: '已达到预览搜索上限。', estimated_from_preview_time: '固定间隔从预览时刻开始估算。',
                    dst_gap_skipped: '已跳过不存在的本地时间。', dst_gap_shifted: '夏令时缺失时刻已顺延。',
                    dst_fold_first: '重复时刻采用第一次。', cron_host_may_differ: 'Cron 的实际触发时间可能不同。',
                };
                for (const w of [...warnings, record.unavailableReason]) {
                    if (w && w !== 'schedule_paused' && w !== 'schedule_unlinked')
                        lines.push(notes[w] ?? w);
                }
                return [{ type: 'text', text: lines.join('\n') }];
            }
            const lines = [`操作：${String(record.action ?? '')}`];
            if (record.taskId)
                lines.push(`任务：${oneLine(String(record.title ?? ''), 40)}（${String(record.taskId)}）`);
            if (record.scheduleId)
                lines.push(`scheduleId：${String(record.scheduleId)}`);
            if (record.liveStatus)
                lines.push(`宿主状态：${String(record.liveStatus)}`);
            if (record.nextOccurrence)
                lines.push(`下次触发：${String(record.nextOccurrence)}`);
            if (record.note)
                lines.push(String(record.note));
            const pending = record.pendingOperations;
            for (const op of pending ?? [])
                lines.push(`待核对操作 ${op.operationId} · ${op.action} · ${op.status}`);
            if (record.scheduleAvailable === false)
                lines.push('当前宿主未挂载 Schedule，定时功能不可用（手动执行不受影响）。');
            return [{ type: 'text', text: lines.join('\n') }];
        },
        async execute(args, active) {
            const sessionId = String(args.sessionId);
            const taskId = args.taskId;
            const action = args.action;
            const timing = args.timing;
            if (action === 'preview') {
                // Never ask the host for a receipt or use an unrelated session's task.
                const task = taskId ? await taskOf(active, sessionId, taskId) : undefined;
                const ref = task?.scheduleRef;
                const stored = ref?.timing;
                let rule;
                if (timing || args.scheduleRule) {
                    // Keep the existing guard against previewing a completely blank clock.
                    if ((timing?.kind === 'daily' || timing?.kind === 'weekly') &&
                        timing.hour === undefined && timing.minute === undefined && timing.dayOfWeek === undefined) {
                        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请提供定时的小时或分钟。');
                    }
                    rule = scheduleRuleOf(timing, args.scheduleRule);
                }
                else if (stored) {
                    const cron = stored.cron;
                    const zone = typeof cron?.time_zone === 'string' ? cron.time_zone.trim() : '';
                    rule = stored.kind === 'every' ? { kind: 'every', everySeconds: stored.every_seconds ?? stored.everySeconds }
                        : stored.kind === 'cron' ? { kind: 'cron', expression: cron?.expression, timeZone: zone || undefined }
                            : stored;
                }
                else {
                    if (task)
                        throw new TaskEngineError('TASK_SCHEDULE_FAILED', '该任务未关联定时规则，请提供 timing 或 scheduleRule。');
                    throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请提供 timing、scheduleRule 或任务 ID。');
                }
                const preview = previewDraft(rule, args.count);
                if (!timing && !args.scheduleRule && ref && ref.state !== 'active') {
                    preview.warnings.push('schedule_' + ref.state);
                }
                return {
                    action, ...(task ? { taskId, title: task.title, revision: task.revision } : {}),
                    ...(ref ? { scheduleState: ref.state } : {}), ...preview,
                };
            }
            if (!taskId)
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请提供任务 ID。');
            if (action !== 'status' && !active.scheduleAdapter.available) {
                // Fail loudly: a soft "success" would let the agent tell the user a
                // schedule exists when the host has no Schedule service at all.
                throw new TaskEngineError('TASK_SCHEDULE_UNAVAILABLE', '当前宿主未挂载 ctx.schedule，定时功能不可用；请用 task_run 手动执行任务，或在启用 Schedule 后重试。');
            }
            switch (action) {
                case 'create': {
                    const created = await active.taskService.scheduleCreate({
                        sessionId,
                        taskId,
                        timing: scheduleRuleOf(timing, args.scheduleRule),
                    });
                    return {
                        ...taskView(created),
                        action,
                        scheduleAvailable: true,
                        scheduleId: created.scheduleId,
                        note: '定时规则已创建并关联；到期投递只表示已触发，TaskRun 状态仍需由 task_run_begin / task_run_finish 更新。',
                    };
                }
                case 'update': {
                    const updated = await active.taskService.scheduleUpdate({
                        sessionId,
                        taskId,
                        timing: scheduleRuleOf(timing, args.scheduleRule),
                    });
                    return { ...taskView(updated), action, scheduleAvailable: true };
                }
                case 'pause': {
                    const result = await active.taskService.scheduleSetActive({ sessionId, taskId, active: false });
                    return {
                        ...taskView(result.task),
                        action,
                        scheduleAvailable: true,
                        note: result.changed ? '定时规则已暂停' : '定时规则此前已处于暂停状态',
                    };
                }
                case 'resume': {
                    const result = await active.taskService.scheduleSetActive({ sessionId, taskId, active: true });
                    return {
                        ...taskView(result.task),
                        action,
                        scheduleAvailable: true,
                        note: result.changed ? '定时规则已恢复，按下一个未来时间点触发' : '定时规则此前已在运行',
                    };
                }
                case 'delete': {
                    const result = await active.taskService.scheduleDelete({ sessionId, taskId });
                    return {
                        ...taskView(result.task),
                        action,
                        scheduleAvailable: true,
                        note: result.alreadyGone ? '宿主中已无该定时规则，仅解除本地关联' : '定时规则已删除，本地关联已解除',
                    };
                }
                case 'run_now': {
                    const result = await active.taskService.scheduleRunNow({ sessionId, taskId });
                    return {
                        ...taskView(await taskOf(active, sessionId, taskId)),
                        action,
                        scheduleAvailable: true,
                        note: result.pending
                            ? '该定时规则已有一次执行占用投递位，本次未重复投递'
                            : '已请求宿主立即投递一次；投递成功不等于任务完成，仍需走 task_run_begin',
                    };
                }
                case 'reconcile': {
                    const { operationId, expectedRevision, confirmed } = args;
                    if (typeof operationId !== 'string' || typeof expectedRevision !== 'number' || confirmed !== true) {
                        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请提供待核对操作 ID、当前任务版本，并确认已核对宿主。');
                    }
                    const { task, op } = await active.taskService.retryScheduleOperation({
                        sessionId, taskId, operationId, expectedRevision, confirmed,
                    });
                    return { ...taskView(task), action, operationId, operationStatus: op.status,
                        scheduleAvailable: true, note: op.lastError ?? '定时操作已对账。' };
                }
                case 'status':
                default: {
                    const status = await active.taskService.scheduleStatus({ sessionId, taskId });
                    const task = await taskOf(active, sessionId, taskId);
                    const pendingOperations = active.taskService.scheduleOperations(sessionId, taskId)
                        .filter(op => op.status === 'failed_needs_user' || op.status === 'reconciling')
                        .slice(-10).map(({ operationId, action, status }) => ({ operationId, action, status }));
                    return {
                        ...taskView(task),
                        action: 'status',
                        scheduleAvailable: status.available,
                        pendingOperations,
                        ...(status.ref ? { scheduleId: status.ref.scheduleId, liveStatus: String(status.live?.status ?? status.ref.state) } : {}),
                        ...(status.live?.scheduledAt ? { nextOccurrence: status.live.scheduledAt } : {}),
                        ...(status.ref ? {} : { note: '该任务尚未关联定时规则' }),
                    };
                }
            }
        },
    }, engine);
}
function scheduleRuleOf(timing, scheduleRule) {
    if (timing && timing.kind)
        return toTiming(timing);
    if (scheduleRule)
        return { kind: 'rrule', rrule: scheduleRule };
    throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '需要提供 timing 或 scheduleRule');
}
async function taskOf(active, sessionId, taskId) {
    return active.taskService.get(sessionId, taskId, { includeRuns: false }).task;
}
