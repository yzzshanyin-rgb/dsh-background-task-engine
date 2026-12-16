/**
 * DSH Schedule adapter (PRD 4.5, 8.3, FR-002, FR-008; acceptance 14.3).
 *
 * The plugin never implements its own scheduler: occurrences, catch-up and
 * delivery are owned by `ctx.schedule`. This adapter only
 *  - translates the plugin's timing input into a documented host timing,
 *  - stores the returned scheduleId on the task (`scheduleRef`),
 *  - maps host failures onto TASK_SCHEDULE_* codes so a failed rule update is
 *    never reported as success.
 *
 * When `ctx.schedule` is not mounted every method throws
 * TASK_SCHEDULE_UNAVAILABLE and manual task execution keeps working
 * (PRD FR-012).
 */
import { compareTimes, parseInstant } from '../utils/occurrence.js';
import { isFirstFold, localOccurrences, zonedParts, zonedWallClockToInstant } from './schedule-time.js';
import { CronExpressionParser } from 'cron-parser';
import { timestampSchema } from '../domain/records.js';
import { TaskEngineError, sanitizeMessage } from '../errors.js';
import { buildSchedulePrompt } from '../prompt/guidance.js';
import { isOlderThanMinutes } from '../utils/time.js';
import { DEFAULT_TIME_ZONE, buildWallClockRrule, describeNextOccurrence, isValidTimeZone, requireTimeZone, } from './schedule-time.js';
const DAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
/** Lowest interval the host Schedule accepts, in seconds. */
export const MIN_EVERY_SECONDS = 60;
function pad(value) {
    return String(value).padStart(2, '0');
}
function assertIntegerInRange(value, min, max, field) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `${field} 必须是 ${min}–${max} 的整数`);
    }
    return value;
}
/**
 * Translate validated timing input into the host's documented timing shapes.
 * Only `at`, `every`, `rrule` and `cron` are passed through; daily/weekly are
 * expressed as an equivalent RRULE so the plugin depends on one less host shape.
 */
/**
 * The zone-aware builder rejects an unknown IANA name; the failure is a user
 * input problem, so it surfaces as the documented arguments error rather than
 * an internal one.
 */
function wallClockRuleOrThrow(timeZone, hour, minute, now, weeklyDay) {
    try {
        return buildWallClockRrule(timeZone ?? DEFAULT_TIME_ZONE, hour, minute, weeklyDay, now);
    }
    catch (error) {
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', error instanceof Error ? error.message : String(error));
    }
}
/** Next occurrence for display, or undefined when the rule cannot be parsed. */
export function describeNextRun(timing, now = new Date(), anchor) {
    const value = timing;
    if (value.kind === 'at') {
        const at = String(value.at ?? '');
        return Number.isFinite(Date.parse(at)) ? at : undefined;
    }
    if (value.kind === 'rrule') {
        const rule = String(value.rrule ?? '');
        const zone = /TZID=([^:\r\n]+)/i.exec(rule)?.[1] ?? DEFAULT_TIME_ZONE;
        return describeNextOccurrence(zone, rule, now)?.split('（', 1)[0];
    }
    if (value.kind === 'cron') {
        const cron = value.cron;
        if (!cron?.expression)
            return undefined;
        try {
            return CronExpressionParser.parse(cron.expression, { currentDate: now, tz: cron.time_zone ?? DEFAULT_TIME_ZONE })
                .next().toDate().toISOString();
        }
        catch {
            return undefined;
        }
    }
    if (value.kind === 'every' && anchor) {
        const interval = Number(value.every_seconds) * 1000;
        const first = Date.parse(anchor);
        if (Number.isFinite(first) && Number.isSafeInteger(interval) && interval >= MIN_EVERY_SECONDS * 1000) {
            const next = first + Math.max(0, Math.floor((now.getTime() - first) / interval) + 1) * interval;
            if (Number.isFinite(next) && Math.abs(next) <= 8.64e15)
                return new Date(next).toISOString();
        }
    }
    return undefined;
}
/** Compare supported schedule forms without treating formatting as a rule change. */
export function sameScheduleTiming(left, right) {
    if (left === undefined || right === undefined)
        return false;
    const normalizeZone = (zone) => new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
    function key(timing) {
        switch (timing.kind) {
            case 'at': {
                const at = Date.parse(String(timing.at));
                return Number.isFinite(at) ? 'at:' + at : undefined;
            }
            case 'every': {
                const seconds = Number(timing.every_seconds);
                return Number.isInteger(seconds) ? 'every:' + seconds : undefined;
            }
            case 'cron': {
                const cron = timing.cron;
                if (!cron?.expression)
                    return undefined;
                const fields = CronExpressionParser.parse(cron.expression).fields;
                return JSON.stringify(['cron', normalizeZone(cron.time_zone ?? DEFAULT_TIME_ZONE),
                    fields.dayOfMonth.isWildcard, fields.dayOfWeek.isWildcard, fields.stringify(true)]);
            }
            case 'rrule': {
                if (typeof timing.rrule !== 'string')
                    return undefined;
                const lines = timing.rrule.replace(/\\n/g, '\n').trim().split(/\r?\n/);
                const start = lines.find(line => /^DTSTART/i.test(line));
                const rule = lines.find(line => /^RRULE:/i.test(line));
                if (!start || !rule || lines.length !== 2)
                    return undefined;
                const anchor = start.trim().replace(/TZID=([^:;]+)/i, (_, zone) => 'TZID=' + normalizeZone(zone));
                const selectors = rule.trim().slice(6).toUpperCase().split(';')
                    .filter(value => value !== 'INTERVAL=1' && value !== 'WKST=MO')
                    .map(value => {
                    const [name, settings] = value.split('=', 2);
                    return name + '=' + settings?.split(',').sort().join(',');
                }).sort();
                return JSON.stringify(['rrule', anchor, selectors]);
            }
            default:
                return undefined;
        }
    }
    try {
        const canonical = key(left);
        return canonical !== undefined && canonical === key(right);
    }
    catch {
        return false;
    }
}
export function scheduleTimingMetadata(timing, scheduledAt) {
    const validTimestamp = timestampSchema.safeParse(scheduledAt);
    const cron = timing.cron;
    const zone = timing.kind === 'cron' ? cron?.time_zone
        : timing.kind === 'rrule' && typeof timing.rrule === 'string' ? /^DTSTART;TZID=([^:\r\n]+):/im.exec(timing.rrule)?.[1] : undefined;
    return {
        nextRunAt: validTimestamp.success && Number.isFinite(Date.parse(validTimestamp.data)) ? validTimestamp.data : undefined,
        timeZone: typeof zone === 'string' && isValidTimeZone(zone) ? zone : undefined,
    };
}
export function toHostTiming(input, now = new Date()) {
    switch (input.kind) {
        case 'at': {
            const millis = Date.parse(input.at);
            if (!Number.isFinite(millis)) {
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', 'at 必须是可解析的 RFC3339 时间，例如 2026-12-01T09:00:00+08:00');
            }
            if (millis < now.getTime() - 60_000) {
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', 'at 必须晚于当前时间');
            }
            return { kind: 'at', at: new Date(millis).toISOString() };
        }
        case 'every': {
            // The host's own record decoder refuses `everySeconds < 60`, so anything
            // lower is rejected here with an argument error instead of a wrapped
            // TASK_SCHEDULE_FAILED after the call.
            const seconds = assertIntegerInRange(input.everySeconds, MIN_EVERY_SECONDS, 30 * 24 * 3600, 'everySeconds');
            return { kind: 'every', every_seconds: seconds };
        }
        case 'rrule': {
            const rule = String(input.rrule ?? '').trim();
            if (!/RRULE:/i.test(rule)) {
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', 'rrule 必须包含 RRULE: 行');
            }
            if (rule.length > 1000) {
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', 'rrule 过长（最多 1000 字符）');
            }
            return { kind: 'rrule', rrule: rule };
        }
        case 'cron': {
            const expression = String(input.expression ?? '').trim();
            if (expression.split(/\s+/).length !== 5) {
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', 'cron 表达式必须是 5 段（分 时 日 月 周）');
            }
            const timeZone = requireTimeZone(input.timeZone);
            try {
                CronExpressionParser.parse(expression, { currentDate: now, tz: timeZone });
            }
            catch {
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', 'Cron 表达式的字段或范围无效。');
            }
            return { kind: 'cron', cron: { expression, time_zone: timeZone } };
        }
        case 'daily': {
            const hour = assertIntegerInRange(input.hour, 0, 23, 'hour');
            const minute = assertIntegerInRange(input.minute, 0, 59, 'minute');
            const { rrule } = wallClockRuleOrThrow(input.timeZone, hour, minute, now);
            return { kind: 'rrule', rrule };
        }
        case 'weekly': {
            const dayOfWeek = assertIntegerInRange(input.dayOfWeek, 0, 6, 'dayOfWeek');
            const hour = assertIntegerInRange(input.hour, 0, 23, 'hour');
            const minute = assertIntegerInRange(input.minute, 0, 59, 'minute');
            const { rrule } = wallClockRuleOrThrow(input.timeZone, hour, minute, now, dayOfWeek);
            return { kind: 'rrule', rrule };
        }
        default:
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '不支持的 timing.kind');
    }
}
/** Read-only estimates. Keep a single anchor and one advancing Cron iterator. */
export function previewSchedule(input, now, count = 1) {
    const asOf = now.toISOString();
    const warnings = new Set();
    const occurrences = [];
    let unavailableReason = null;
    let nextRunAt = null;
    const add = (atUtc, ruleZone, source) => {
        if (compareTimes(atUtc, occurrences.at(-1)?.atUtc ?? asOf) > 0)
            occurrences.push({ atUtc, ruleZone, source });
    };
    try {
        if (!Number.isInteger(count) || count < 1 || count > 3)
            throw Error('count 必须为 1–3');
        if (input.kind === 'at') {
            const t = parseInstant(input.at);
            if (!t)
                throw Error('一次性时间无效');
            const text = new Date(Number(t.epochSeconds) * 1000).toISOString().slice(0, 19);
            nextRunAt =
                text +
                    '.' +
                    String(t.nanos)
                        .padStart(9, '0')
                        .replace(/^(\d{3}\d*?)0+$/, '$1') +
                    'Z';
            add(nextRunAt, 'UTC', 'at');
            if (!occurrences.length)
                unavailableReason = 'past_due_at';
        }
        else if (input.kind === 'every') {
            toHostTiming(input, now);
            warnings.add('estimated_from_preview_time');
            for (let i = 1; i <= count; i++)
                add(new Date(now.getTime() + i * input.everySeconds * 1000).toISOString(), 'UTC', 'interval_estimate');
        }
        else if (input.kind === 'cron') {
            const zone = requireTimeZone(input.timeZone);
            const parts = input.expression.trim().split(/\s+/);
            if (parts.length !== 5)
                throw Error('Cron 需要五个字段');
            const iterator = CronExpressionParser.parse(input.expression, { currentDate: now, tz: zone });
            warnings.add('cron_host_may_differ');
            for (let i = 0; i < count; i++) {
                const next = iterator.next().toDate();
                const local = zonedParts(zone, next);
                if (parts.slice(0, 2).every(p => /^\d+$/.test(p))) {
                    const requested = { ...local, hour: Number(parts[1]), minute: Number(parts[0]) };
                    if ((requested.hour !== local.hour || requested.minute !== local.minute) &&
                        zonedWallClockToInstant(zone, requested).getTime() === next.getTime())
                        warnings.add('dst_gap_shifted');
                    if (isFirstFold(zone, next))
                        warnings.add('dst_fold_first');
                }
                add(next.toISOString(), zone, 'cron_estimate');
            }
        }
        else {
            const rule = input.kind === 'rrule'
                ? input.rrule.trim()
                : buildWallClockRrule(input.timeZone ?? DEFAULT_TIME_ZONE, input.hour, input.minute, input.kind === 'weekly' ? input.dayOfWeek : undefined, now, warnings).rrule;
            const zone = /TZID=([^:\r\n]+)/i.exec(rule)?.[1];
            if (zone)
                requireTimeZone(zone);
            const result = localOccurrences(DEFAULT_TIME_ZONE, rule, now, count, warnings);
            if (!result)
                unavailableReason = 'unsupported_rrule';
            else {
                for (const time of result.dates)
                    add(time, result.zone, 'rrule_estimate');
                if (!occurrences.length)
                    unavailableReason = 'search_limit';
            }
        }
    }
    catch (error) {
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', error instanceof Error ? error.message : '定时预览参数无效。');
    }
    return {
        asOf,
        nextRunAt: nextRunAt ?? occurrences[0]?.atUtc ?? null,
        occurrences,
        warnings: [...warnings],
        unavailableReason,
    };
}
// Only simplify rules that match the exact wall-clock shape written by this plugin.
// Journal evidence and arbitrary RRULEs retain the full technical description.
export function describeTiming(timing, originalKind) {
    if (originalKind === 'every' && timing.kind === 'every') {
        const seconds = Number('everySeconds' in timing ? timing.everySeconds : timing.every_seconds);
        for (const [scale, unit] of [[86400, '天'], [3600, '小时'], [60, '分钟']]) {
            if (seconds > 0 && seconds % scale === 0)
                return '每 ' + seconds / scale + ' ' + unit;
        }
    }
    if (timing.kind === 'rrule' && (originalKind === 'daily' || originalKind === 'weekly')) {
        const match = /^DTSTART;TZID=([^:\r\n]+):\d{8}T(\d{2})(\d{2})00\r?\nRRULE:FREQ=(DAILY|WEEKLY)(?:;BYDAY=(SU|MO|TU|WE|TH|FR|SA))?$/.exec(String(timing.rrule));
        if (match && match[4]?.toLowerCase() === originalKind && (originalKind === 'weekly') === Boolean(match[5])) {
            const weekday = DAY_CODES.findIndex(day => day === match[5]);
            const prefix = weekday < 0 ? '每天' : '每周' + '日一二三四五六'[weekday];
            return prefix + ' ' + match[2] + ':' + match[3] + ' · ' + match[1];
        }
    }
    const value = timing;
    switch (value.kind) {
        case 'at':
            return `一次性 · ${String(value.at ?? '')}`;
        case 'every':
            return `间隔 · 每 ${String(value.everySeconds ?? value.every_seconds ?? '?')} 秒`;
        case 'rrule':
            return `重复规则 · ${String(value.rrule ?? '').replace(/\n/g, ' ')}`;
        case 'cron': {
            const cron = value.cron;
            const zone = String(cron?.time_zone ?? '');
            const expression = String(cron?.expression ?? value.expression ?? '');
            return `Cron · ${expression}${zone === '' ? '' : `（${zone}）`}`;
        }
        case 'daily':
            return `每天 · ${pad(Number(value.hour ?? 0))}:${pad(Number(value.minute ?? 0))}（${String(value.timeZone ?? DEFAULT_TIME_ZONE)}）`;
        case 'weekly':
            return `每周 ${DAY_CODES[Number(value.dayOfWeek ?? 0)] ?? '?'} · ${pad(Number(value.hour ?? 0))}:${pad(Number(value.minute ?? 0))}`;
        default:
            return String(value.kind ?? 'unknown');
    }
}
export class ScheduleAdapter {
    source;
    log;
    constructor(source, log) {
        this.source = source;
        this.log = log;
    }
    get schedule() {
        const service = typeof this.source === 'function' ? this.source() : this.source;
        return typeof service?.create === 'function' && typeof service.edit === 'function' ? service : undefined;
    }
    get available() {
        return this.schedule !== undefined;
    }
    require() {
        const schedule = this.schedule;
        if (!schedule) {
            throw new TaskEngineError('TASK_SCHEDULE_UNAVAILABLE', '当前宿主未挂载 Schedule 能力，定时任务不可用；手动任务仍可正常执行');
        }
        return schedule;
    }
    async create(input) {
        const schedule = this.require();
        const hostTiming = toHostTiming(input.timing, input.now);
        const title = `后台任务 · ${input.taskTitle}`.slice(0, 120);
        const prompt = buildSchedulePrompt({ taskId: input.taskId, taskTitle: input.taskTitle });
        try {
            const entry = await schedule.create({
                title,
                prompt,
                timing: hostTiming,
                target: { kind: 'session', sessionId: input.sessionId },
            }, input.sessionId);
            if (!entry || typeof entry.id !== 'string' || entry.id.length === 0) {
                throw new TaskEngineError('TASK_SCHEDULE_FAILED', 'Schedule 创建未返回有效 scheduleId');
            }
            return { scheduleId: entry.id, entry };
        }
        catch (error) {
            throw this.wrap('创建定时规则', error);
        }
    }
    async update(input) {
        const schedule = this.require();
        const patch = {};
        if (input.patch.timing)
            patch.timing = toHostTiming(input.patch.timing, input.now);
        if (input.patch.title)
            patch.title = input.patch.title.slice(0, 120);
        if (input.patch.prompt)
            patch.prompt = input.patch.prompt;
        if (input.patch.active !== undefined)
            patch.active = input.patch.active;
        try {
            const result = await schedule.edit({ id: input.scheduleId, action: 'update', patch }, input.sessionId);
            if (result.code) {
                throw new TaskEngineError('TASK_SCHEDULE_FAILED', `Schedule 更新失败：${String(result.code)}`);
            }
            return result;
        }
        catch (error) {
            throw this.wrap('更新定时规则', error);
        }
    }
    async remove(scheduleId, sessionId) {
        const schedule = this.require();
        try {
            const result = await schedule.edit({ id: scheduleId, action: 'delete' }, sessionId);
            if (result.deleted)
                return { deleted: true, alreadyGone: false };
            const code = result.code;
            if (code === 'schedule_not_found')
                return { deleted: false, alreadyGone: true };
            throw new TaskEngineError('TASK_SCHEDULE_FAILED', `Schedule 删除失败：${code ?? 'unknown'}`);
        }
        catch (error) {
            throw this.wrap('删除定时规则', error);
        }
    }
    async view(scheduleId) {
        const schedule = this.require();
        const result = (await schedule.view({ id: scheduleId }));
        const code = result.code;
        if (code === 'schedule_not_found')
            return undefined;
        if (code || result.id !== scheduleId)
            throw new TaskEngineError('TASK_SCHEDULE_FAILED', '宿主未返回可核验的定时规则');
        return this.withTiming(result);
    }
    /**
     * Every live schedule whose delivery prompt names this task.
     *
     * Reconciliation needs this after a crash between "host created the rule" and
     * "we stored its id": the only link left is the prompt we injected.
     */
    async findByTaskId(taskId, sessionId) {
        if (!this.available)
            return [];
        try {
            return await this.scanRules((item) => typeof item.prompt === 'string'
                && item.prompt.split('\n').includes(`task_id_json: ${JSON.stringify(taskId)}`)
                && item.target?.kind === 'session' && item.target.sessionId === sessionId);
        }
        catch (error) {
            throw this.wrap('读取定时规则列表', error);
        }
    }
    /**
     * Any rule that mentions this task at all, matched loosely.
     *
     * Reconciliation uses it as a second opinion before declaring that a create
     * never happened: a host that rewrites the prompt would otherwise make a live
     * rule look absent, and marking the journal row `failed` would invite a
     * duplicate rule on retry.
     */
    async hasTaskHint(taskId, _sessionId) {
        if (!this.available)
            return false;
        try {
            const matches = await this.scanRules((item) => typeof item.prompt === 'string' && item.prompt.includes(taskId));
            return matches.length > 0;
        }
        catch (error) {
            throw this.wrap('读取定时规则列表', error);
        }
    }
    /** Page through every host rule; an unreadable page is an error, not an empty answer. */
    async scanRules(match) {
        const schedule = this.require();
        const limit = 500;
        const matches = [];
        const seen = new Set();
        let offset = 0;
        for (let pageNumber = 0; pageNumber < 100; pageNumber += 1) {
            const page = await schedule.list({ limit, offset });
            if (!Array.isArray(page?.items))
                throw new Error('宿主未返回规则列表');
            if (page.offset !== undefined && page.offset !== offset)
                throw new Error('宿主规则列表偏移量不一致');
            for (const item of page.items) {
                if (seen.has(item.id))
                    throw new Error('宿主规则列表包含重复规则');
                seen.add(item.id);
                if (match(item))
                    matches.push(this.withTiming(item));
            }
            offset += page.items.length;
            if (page.total !== undefined ? offset >= page.total : page.items.length < limit)
                return matches;
            if (page.items.length === 0)
                break;
        }
        throw new Error('无法核验完整的宿主规则列表');
    }
    async runNow(scheduleId, sessionId) {
        const schedule = this.require();
        try {
            const result = await schedule.run({ id: scheduleId });
            if (result.code === 'schedule_execution_pending') {
                return { pending: true };
            }
            if (result.code === 'schedule_not_found' && sessionId)
                return { pending: false, rejected: true };
            if (result.code !== undefined || result.id !== scheduleId) {
                throw new TaskEngineError('TASK_SCHEDULE_FAILED', '宿主未返回可核验的试触发结果');
            }
            const receipt = result.lastDelivery;
            return {
                pending: false,
                ...(receipt && receipt.targetSessionId === sessionId && Number.isFinite(Date.parse(receipt.scheduledAt))
                    && Number.isFinite(Date.parse(receipt.deliveredAt))
                    ? { occurrenceKey: receipt.scheduledAt, deliveredAt: receipt.deliveredAt } : {}),
            };
        }
        catch (error) {
            throw this.wrap('立即运行定时规则', error);
        }
    }
    withTiming(entry) {
        if (entry.timing !== undefined)
            return entry;
        // The desktop host exposes rule fields directly on Schedule entries.
        switch (entry.kind) {
            case 'at':
                return { ...entry, timing: { kind: 'at', at: entry.scheduledAt } };
            case 'every':
                return { ...entry, timing: { kind: 'every', every_seconds: entry.everySeconds } };
            case 'rrule':
                return { ...entry, timing: { kind: 'rrule', rrule: entry.rrule } };
            case 'cron':
                return { ...entry, timing: { kind: 'cron', cron: { expression: entry.expression, time_zone: entry.timeZone } } };
            default:
                return entry;
        }
    }
    wrap(action, error) {
        if (error instanceof TaskEngineError)
            return error;
        const message = error instanceof Error ? error.message : String(error);
        if (/schedule\/input-invalid|input-invalid/.test(message)) {
            return new TaskEngineError('TASK_SCHEDULE_FAILED', `${action}失败：Schedule 认为参数非法（${sanitizeMessage(message, 200)}）`);
        }
        if (/schedule\/target-archived|target-archived/.test(message)) {
            return new TaskEngineError('TASK_SCHEDULE_FAILED', `${action}失败：目标 Session 已归档，请在本会话重新创建定时规则`);
        }
        return new TaskEngineError('TASK_SCHEDULE_FAILED', `${action}失败：${sanitizeMessage(message, 300)}`);
    }
}
/** Loose staleness helper used by diagnostics (kept here to avoid cycles). */
export function scheduleLooksStale(scheduledAt, minutes) {
    return isOlderThanMinutes(scheduledAt, minutes);
}
