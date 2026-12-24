/**
 * Read/write API for the in-app task board (1.2.0 §6).
 *
 * The board lives in the DSH Web/Desktop page, so it talks to the plugin over
 * the host's own `webServer` — the same channel dshmarket and dsh-context use.
 *
 * Three rules shape this file:
 *   - every request passes a same-origin fence before any work happens. The host
 *     does not gate plugin routes with its RPC admission layer, so a route that
 *     skipped this would be callable by any web page the user has open.
 *   - the session is the *only* authority: every query is filtered by the
 *     `session` the page supplies, and no endpoint lists sessions. A caller
 *     cannot reach another session's tasks by guessing a task id, because the
 *     repository's ownership check answers "not found" identically.
 *   - the board never computes state. Progress, health and "can resume" are
 *     produced by the services; the client only formats them.
 */
import { isIP } from 'node:net';
import { sanitizeMessage, TaskEngineError, toErrorPayload } from '../errors.js';
import { HEALTH_LABELS, runHealth } from '../domain/state.js';
import { describeNextRun } from './schedule-adapter.js';
import { RUN_STATUSES, livenessDecisions, runtimeInputsSchema } from '../domain/records.js';
import { batchStatus, applyBatch, boardAttention, boardDiagnostics, boardOverview, boardRuns, computeTaskHealth, configureBoardSchedule, createBoardTask, editBoardTask, importBoardTasks, previewDraft } from './board-center.js';
export const ROUTE_PREFIX = '/dsh-background-task/api';
const BOARD_REQUEST_ID = /^[A-Za-z0-9_-]{8,100}$/;
/** Limit bursts across all board routes without persisting client selectors. */
function createWriteAdmission(message = '看板写入过于频繁，请稍后重试。') {
    const sessions = new Map();
    const capacity = 30;
    const maxSessions = 512;
    const globalCapacity = 100;
    const sessionRefillMs = 100;
    const globalRefillMs = 50;
    let global = { tokens: globalCapacity, at: performance.now() };
    return (session, cost = 1, reviewedRetry = false) => {
        const now = performance.now();
        const previous = sessions.get(session);
        const tokens = previous ? Math.min(capacity, previous.tokens + (now - previous.at) / sessionRefillMs) : capacity;
        const globalTokens = Math.min(globalCapacity, global.tokens + (now - global.at) / globalRefillMs);
        const requiredSession = Math.min(cost, capacity);
        if ((!reviewedRetry && tokens < requiredSession) || globalTokens < cost) {
            const sessionWaitMs = Math.max(0, (requiredSession - tokens) * sessionRefillMs);
            const globalWaitMs = Math.max(0, (cost - globalTokens) * globalRefillMs);
            const retryAfterSeconds = Math.max(1, Math.ceil(Math.max(sessionWaitMs, globalWaitMs) / 1000));
            throw new TaskEngineError('TASK_RATE_LIMITED', message, {
                details: { retryAfterSeconds },
            });
        }
        if (!previous && sessions.size >= maxSessions)
            sessions.delete(sessions.keys().next().value);
        sessions.delete(session);
        sessions.set(session, { tokens: tokens - cost, at: now });
        global = { tokens: globalTokens - cost, at: now };
    };
}
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
function headerValue(value) {
    if (typeof value === 'string')
        return value;
    if (Array.isArray(value))
        return value[0];
    return undefined;
}
/** `host[:port]` → lowercase hostname, tolerating IPv6 brackets. */
function hostnameOf(authority) {
    const trimmed = authority.trim();
    if (trimmed === '')
        return undefined;
    if (trimmed === '::1')
        return trimmed;
    if (trimmed.startsWith('[')) {
        const close = trimmed.indexOf(']');
        if (close === -1)
            return undefined;
        return trimmed.slice(0, close + 1).toLowerCase();
    }
    const colon = trimmed.lastIndexOf(':');
    return (colon === -1 ? trimmed : trimmed.slice(0, colon)).toLowerCase();
}
function isLoopbackName(name) {
    if (name === undefined)
        return false;
    if (LOOPBACK_HOSTNAMES.has(name))
        return true;
    return isIP(name) === 4 && name.startsWith('127.');
}
export function admissionVerdict(request) {
    const host = headerValue(request.headers.host);
    if (host === undefined || host.trim() === '')
        return { ok: false, status: 400, reason: '缺少 Host 头' };
    const authority = host.trim();
    const hostName = hostnameOf(host);
    const hostAllowed = /^(?:[a-z0-9.]+|\[::1\])(?::[0-9]{1,5})?$/i.test(authority)
        && isLoopbackName(hostName);
    if (request.bindHost !== undefined && !isLoopbackName(hostnameOf(request.bindHost))) {
        return { ok: false, status: 403, reason: '看板仅在宿主绑定回环地址时启用' };
    }
    if (request.remoteAddress !== undefined && !isLoopbackName(request.remoteAddress.replace(/^::ffff:/i, ''))) {
        return { ok: false, status: 403, reason: '拒绝非本机连接' };
    }
    if (Object.keys(request.headers).some(name => /^(?:forwarded|x-forwarded-.+|x-real-ip)$/i.test(name) && request.headers[name] !== undefined)) {
        return { ok: false, status: 403, reason: '看板不接受转发连接' };
    }
    const site = headerValue(request.headers['sec-fetch-site']);
    if (site !== undefined && site !== 'same-origin' && site !== 'none') {
        return { ok: false, status: 403, reason: '拒绝跨站请求' };
    }
    const origin = headerValue(request.headers.origin);
    if (origin !== undefined) {
        try {
            const parsed = new URL(origin);
            const protocol = request.protocol ?? parsed.protocol;
            if (!['http:', 'https:'].includes(protocol) || origin !== parsed.origin || parsed.protocol !== protocol
                || parsed.origin !== new URL(protocol + '//' + authority).origin) {
                return { ok: false, status: 403, reason: 'Origin 与本机监听来源不一致' };
            }
        }
        catch {
            return { ok: false, status: 403, reason: 'Origin 无法解析' };
        }
    }
    if (!hostAllowed) {
        return { ok: false, status: 403, reason: 'Host 不是本机回环地址' };
    }
    return { ok: true };
}
export function registerUiRoutes(ctx, engine, onRegistered) {
    const inject = ctx.inject;
    if (typeof inject !== 'function')
        return;
    inject.call(ctx, ['webServer'], (scoped) => {
        const server = scoped.webServer;
        if (!server || typeof server.register !== 'function')
            return;
        const disposers = [];
        const admitWrite = createWriteAdmission();
        const admitCheck = createWriteAdmission('批量核对过于频繁，请稍后重试。');
        const admitPreview = createWriteAdmission('定时预览过于频繁，请稍后重试。');
        // Charge both buckets. Only a reviewed item may borrow from its session,
        // at most once per original ID and ten times per large batch.
        const batches = new Map();
        const checkBatch = async (active, session, body) => {
            const result = await batchStatus(active, session, body);
            const recent = batches.get(session);
            if (recent) {
                for (const row of result.items) {
                    recent.reviewed.delete(row.taskId);
                    if (recent.ids.has(row.taskId) && row.current && !row.scheduleReviewRequired)
                        recent.reviewed.set(row.taskId, row.current.revision);
                }
            }
            return result;
        };
        const admitBatch = (session, body) => {
            const items = Array.isArray(body.items) ? body.items : [];
            const recent = batches.get(session);
            const retry = items.length === 1 && recent && recent.expires > performance.now()
                && recent.action === body.action && recent.reviewed.has(items[0]?.taskId)
                && recent.reviewed.get(items[0].taskId) === items[0].expectedRevision;
            admitWrite(session, Math.max(1, Math.min(50, items.length)), retry);
            if (retry && recent) {
                const id = items[0].taskId;
                recent.ids.delete(id);
                recent.reviewed.delete(id);
                if (--recent.remaining === 0 || recent.ids.size === 0)
                    batches.delete(session);
                return;
            }
            batches.delete(session);
            if (items.length >= 30 && items.length <= 50 && typeof body.action === 'string' && body.action.length <= 16) {
                if (batches.size >= 512)
                    batches.delete(batches.keys().next().value);
                const ids = new Set(items.map(item => item?.taskId).filter(id => typeof id === 'string' && id.length <= 64));
                batches.set(session, { ids, action: body.action, reviewed: new Map(), remaining: 10, expires: performance.now() + 5000 });
            }
        };
        const binding = () => server.host;
        /** Every handler reaches the engine only through here. */
        const guard = (handler) => async (req, res) => {
            const verdict = admissionVerdict({
                headers: req?.headers ?? {}, bindHost: binding(), remoteAddress: req?.socket?.remoteAddress,
                protocol: req?.socket ? (req.socket.encrypted ? 'https:' : 'http:') : undefined,
            });
            if (!verdict.ok) {
                writeJson(res, verdict.status, {
                    success: false,
                    error: { code: 'TASK_PERMISSION_DENIED', message: verdict.reason, retryable: false },
                });
                return;
            }
            await handler(req, res);
        };
        const routes = [
            { path: `${ROUTE_PREFIX}/overview`, handler: centerRead(engine, (active, session, q) => boardOverview(active, session, q.get('timeZone') ?? 'UTC', new Date(), q.get('summary') === '1')) },
            { path: `${ROUTE_PREFIX}/task-import`, handler: centerWrite(engine, session => admitWrite(session), (active, session, body) => importBoardTasks(active, session, body), 256 * 1024) },
            { path: `${ROUTE_PREFIX}/runs`, handler: centerRead(engine, (active, session, q) => boardRuns(active, session, q, clampLimit(q.get('limit'), 20, 50))) },
            { path: `${ROUTE_PREFIX}/diagnostics`, handler: centerRead(engine, (active, session) => boardDiagnostics(active, session), false) },
            { path: `${ROUTE_PREFIX}/task-edit`, handler: centerRead(engine, (active, session, q) => {
                    const task = active.repository.requireOwnedTask(requireParam(q.get('taskId'), 'taskId'), session);
                    const { boardCreation: _receipt, ownerSessionId: _owner, retiredScheduleIds: _retired, ...definition } = task;
                    return { task: definition, stepLimit: active.config.maxStepsPerTask.get(), scheduleAvailable: active.scheduleAdapter.available };
                }) },
            { path: `${ROUTE_PREFIX}/task-create`, handler: centerWrite(engine, session => admitWrite(session), async (active, session, body) => {
                    const { taskId, revision } = await createBoardTask(active, session, body);
                    return { taskId, revision };
                }, 640 * 1024) },
            { path: `${ROUTE_PREFIX}/batch-status`, handler: centerWrite(engine, session => admitCheck(session), checkBatch) },
            { path: `${ROUTE_PREFIX}/batch-action`, handler: centerWrite(engine, admitBatch, applyBatch) },
            { path: `${ROUTE_PREFIX}/status`, handler: statusRoute(engine, binding) },
            { path: `${ROUTE_PREFIX}/tasks`, handler: tasksRoute(engine) },
            { path: `${ROUTE_PREFIX}/task`, handler: taskRoute(engine) },
            { path: `${ROUTE_PREFIX}/run`, handler: runRoute(engine) },
            { path: `${ROUTE_PREFIX}/action`, handler: actionRoute(engine, admitWrite, admitPreview) },
            { path: `${ROUTE_PREFIX}/attention`, handler: attentionRoute(engine) },
            { path: `${ROUTE_PREFIX}/health-check`, handler: healthCheckRoute(engine, admitWrite) },
            { path: `${ROUTE_PREFIX}/notifications`, handler: notificationsRoute(engine) },
        ];
        for (const route of routes) {
            try {
                disposers.push(server.register({ kind: 'exact', path: route.path, handler: guard(route.handler) }));
            }
            catch (error) {
                ctx.logger?.warn?.(`[background-task-engine] 注册 UI 路由 ${route.path} 失败：${String(error)}`);
            }
        }
        onRegistered?.(disposers.length > 0);
        scoped.effect?.(() => () => {
            for (const dispose of disposers) {
                try {
                    dispose();
                }
                catch {
                    // A route that is already gone needs no second removal.
                }
            }
        });
    });
}
// ---------------------------------------------------------------- routes
function centerRead(engine, read, requireReady = true) {
    return async (req, res) => handle(res, async () => {
        const params = query(req);
        const session = requireSession(params.get('session'));
        const active = engine();
        if (requireReady)
            await active.waitReady();
        else
            await active.waitReady().catch(() => undefined);
        return read(active, session, params);
    });
}
function centerWrite(engine, admit, write, maxBytes) {
    return async (req, res) => handle(res, async () => {
        if (req.method !== 'POST')
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '该接口只接受 POST');
        const body = await readBody(req, maxBytes);
        const session = requireSession(typeof body.session === 'string' ? body.session : undefined);
        admit(session, body);
        const active = engine();
        await active.waitReady();
        return write(active, session, body);
    });
}
function statusRoute(engine, binding) {
    return async (req, res) => {
        await handle(res, async () => {
            const session = query(req).get('session') ?? '';
            const active = engine();
            const diagnostics = await active.diagnosticsFor(session);
            return {
                storageAvailable: diagnostics.storageAvailable,
                stepLimit: active.config.maxStepsPerTask.get(),
                scheduleAvailable: diagnostics.scheduleAvailable,
                activeRunCount: diagnostics.activeRunCount,
                blockedRunCount: diagnostics.blockedRunCount,
                interruptedRunCount: diagnostics.interruptedRunCount,
                integrityStatus: diagnostics.integrityStatus,
                lastRecoveryScanAt: diagnostics.lastRecoveryScanAt ?? null,
                unsettledScheduleOps: diagnostics.unsettledScheduleOps,
                needsUserScheduleOps: diagnostics.needsUserScheduleOps,
                executionCapabilities: diagnostics.storageAvailable ? active.executionCapabilities() : null,
                // The board routes are served by the host's local web server, which has no
                // per-request authentication: the session below is a data selector, not a
                // verified identity. Saying so in the payload keeps the UI honest.
                deploymentModel: 'local-single-user',
                sessionVerified: false,
                // Say plainly what the routes rely on: they are fenced to this listener's
                // own origin, which stops other web pages, but they still carry no DSH
                // peer authentication of their own.
                boardFence: 'same-origin',
                boardNetworkAccess: 'loopback-only',
                boardBinding: binding() === undefined ? 'unreported' : 'loopback',
                boardDirectConnection: req?.socket?.remoteAddress === undefined ? 'unreported' : 'verified',
                boardAuthenticated: false,
            };
        });
    };
}
function tasksRoute(engine) {
    return async (req, res) => {
        await handle(res, async () => {
            const q = query(req);
            const session = requireSession(q.get('session'));
            const active = engine();
            await active.waitReady();
            const sort = q.get('sort');
            const schedule = q.get('schedule');
            const runStatus = q.get('runStatus');
            const favorite = q.get('favorite');
            const status = q.get('status');
            const page = active.taskService.list({
                sessionId: session,
                ...(status === null || !isTaskStatus(status) ? {} : { status }),
                ...(q.get('query') === null ? {} : { query: String(q.get('query')) }),
                sort: ['updated', 'created', 'last-run', 'name', 'next'].includes(sort ?? '') ? sort : undefined,
                schedule: ['any', 'none', 'active', 'paused'].includes(schedule ?? '') ? schedule : undefined,
                runStatus: runStatus === 'none' || RUN_STATUSES.some(value => value === runStatus) ? runStatus : undefined,
                favorite: favorite === 'true' || favorite === 'false' ? favorite === 'true' : undefined,
                tag: q.get('tag')?.trim(),
                limit: clampLimit(q.get('limit'), 20, 50),
                ...(q.get('cursor') === null ? {} : { cursor: String(q.get('cursor')) }),
            }, true);
            const now = new Date();
            const items = page.items.map((row) => {
                const run = row.board?.lastRun ?? undefined;
                const result = row.board;
                const success = result?.latestSuccess;
                const health = run === undefined ? null : healthOf(active, run, now).health;
                const ref = row.board?.ref;
                const predicted = ref ? describeNextRun(ref.timing, now, ref.nextRunAt) : undefined;
                const queueExpired = active.runService.isQueueExpired(run, now);
                const currentStep = run?.templateSnapshot.steps.find((step) => step.stepId === run.currentStepId);
                return {
                    taskId: row.taskId,
                    title: row.title,
                    description: row.description ?? null,
                    favorite: row.favorite,
                    tags: row.tags,
                    ...(row.inputs?.length ? { inputs: row.inputs } : {}),
                    createdAt: row.createdAt,
                    status: row.status,
                    revision: row.revision,
                    stepCount: row.stepCount,
                    updatedAt: row.updatedAt,
                    trigger: row.schedule === null ? 'manual' : 'schedule',
                    schedule: row.schedule && {
                        ...row.schedule,
                        timingKind: ref?.timingKind,
                        rule: ref?.timing,
                        nextRunAt: row.schedule.state === 'active' && ref && Date.parse(predicted ?? '') > now.getTime() ? predicted : null,
                        latestScheduledRun: scheduledRun(result?.latestScheduled ?? null),
                        nextRunSource: 'estimated',
                    },
                    latestSuccessfulRun: success ? {
                        runId: success.runId, finishedAt: success.finishedAt ?? null, artifactCount: success.artifacts?.length ?? 0,
                    } : null,
                    lastRun: row.lastRun === null ? null : {
                        ...row.lastRun,
                        health,
                        progress: run?.progress,
                        requiredCompleted: run?.requiredCompleted,
                        requiredTotal: run?.requiredTotal,
                        awaitingAgent: run?.status === 'queued' && !queueExpired,
                        queueExpired,
                        currentStepId: run?.currentStepId,
                        currentStepTitle: currentStep?.title,
                        updatedAt: run?.updatedAt,
                    },
                };
            });
            return { items, nextCursor: page.nextCursor ?? null,
                boardRefreshSeconds: active.config.boardRefreshSeconds.get(),
                enableBoardNotifications: active.config.enableBoardNotifications.get() };
        });
    };
}
function taskRoute(engine) {
    return async (req, res) => {
        await handle(res, async () => {
            const q = query(req);
            const session = requireSession(q.get('session'));
            const taskId = requireParam(q.get('taskId'), 'taskId');
            const active = engine();
            await active.waitReady();
            const detail = active.taskService.get(session, taskId, { includeRuns: false });
            const task = detail.task;
            const runs = active.repository.listRunsByTask(taskId)
                .filter((run) => run.taskOwnerSessionId === session)
                .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId))
                .slice(0, 20);
            const now = new Date();
            const taskHealth = computeTaskHealth(runs);
            const scheduleData = await active.taskService.boardSchedule(session, task);
            const success = active.taskService.latestBoardRuns(session, [{ taskId }]).get(taskId)?.latestSuccess;
            const test = scheduleData?.latestTest;
            const schedule = scheduleData === null ? null : {
                ...scheduleData,
                latestScheduledRun: scheduledRun(scheduleData.latestScheduledRun),
                latestDelivery: scheduleData.latestDelivery && { ...scheduleData.latestDelivery, run: scheduledRun(scheduleData.latestDelivery.run) },
                latestTest: test && { ...test, run: scheduledRun(test.run) },
            };
            return {
                boardRefreshSeconds: active.config.boardRefreshSeconds.get(),
                scheduleAvailable: active.scheduleAdapter.available,
                task: {
                    taskId: task.taskId,
                    title: task.title,
                    description: task.description ?? null,
                    favorite: task.favorite ?? false,
                    tags: task.tags ?? [],
                    inputs: task.inputs ?? [],
                    status: task.status,
                    revision: task.revision,
                    createdAt: task.createdAt,
                    updatedAt: task.updatedAt,
                    steps: task.steps.map((step) => ({
                        stepId: step.stepId,
                        order: step.order,
                        title: step.title,
                        required: step.required !== false,
                        retryPolicy: step.retryPolicy ?? null,
                    })),
                },
                schedule,
                health: taskHealth,
                latestSuccessfulRun: success ? {
                    runId: success.runId, finishedAt: success.finishedAt ?? null, summary: boardText(success.summary),
                    artifacts: success.artifacts ?? [],
                } : null,
                operations: active.taskService.scheduleOperations(session, taskId).map((op) => ({
                    operationId: op.operationId,
                    taskId: op.taskId,
                    scheduleId: op.scheduleId ?? null,
                    action: op.action,
                    status: op.status,
                    lastError: boardText(op.lastError),
                    createdAt: op.createdAt,
                    updatedAt: op.updatedAt,
                })),
                runs: runs.slice(0, 20).map((run) => {
                    const summary = summarizeRun(active, run, now);
                    if (!summary.resumable)
                        return summary;
                    return { ...summary, resumable: active.runService.recoveryPreview(session, run.runId)?.canResume === true };
                }),
            };
        });
    };
}
function runRoute(engine) {
    return async (req, res) => {
        await handle(res, async () => {
            const q = query(req);
            const session = requireSession(q.get('session'));
            const runId = requireParam(q.get('runId'), 'runId');
            const active = engine();
            await active.waitReady();
            const run = active.repository.requireOwnedRun(runId, session);
            const steps = await active.runService.stepsOf(runId);
            const resumePreview = active.runService.recoveryPreview(session, runId);
            return {
                boardRefreshSeconds: active.config.boardRefreshSeconds.get(),
                run: { ...summarizeRun(active, run, new Date()), resumable: resumePreview?.canResume === true },
                steps: steps
                    .slice()
                    .sort((a, b) => a.order - b.order)
                    .map((step) => stepView(step)),
                artifacts: run.artifacts ?? [],
                templateSnapshot: run.templateSnapshot,
                relatedRuns: active.repository.listRunsByTask(run.taskId).filter(item => item.taskOwnerSessionId === session
                    && item.resumesRunId === runId).sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 20)
                    .map(item => ({ runId: item.runId, status: item.status })),
                recovery: run.recoveryConfirmation ? { ...run.recoveryConfirmation,
                    confirmationNote: boardText(run.recoveryConfirmation.confirmationNote) } : null,
                resumePreview,
                livenessPreview: active.runService.livenessPreview(run) ?? null,
            };
        });
    };
}
function attentionRoute(engine) {
    return async (req, res) => {
        await handle(res, async () => {
            const q = query(req);
            const session = requireSession(q.get('session'));
            const active = engine();
            await active.waitReady();
            if (q.get('scope') === 'all')
                return boardAttention(active, session, clampLimit(q.get('limit'), 20, 50), q.get('cursor') ?? undefined);
            return { ...active.runService.attentionPage(session, clampLimit(q.get('limit'), 20, 50), q.get('cursor') ?? undefined),
                boardRefreshSeconds: active.config.boardRefreshSeconds.get() };
        });
    };
}
function healthCheckRoute(engine, admitWrite) {
    return async (req, res) => {
        await handle(res, async () => {
            if (req.method !== 'POST')
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '该接口只接受 POST');
            const body = await readBody(req);
            const sessionId = requireSession(typeof body.session === 'string' ? body.session : undefined);
            admitWrite(sessionId);
            const active = engine();
            await active.waitReady();
            return active.runService.scanStale({ startup: false, sessionId });
        });
    };
}
function notificationsRoute(engine) {
    return async (req, res) => {
        await handle(res, async () => {
            const q = query(req);
            const session = requireSession(q.get('session'));
            const active = engine();
            await active.waitReady();
            const enabled = active.config.enableBoardNotifications.get();
            const now = new Date();
            const limit = clampLimit(q.get('limit'), 20, 50);
            const ownerRuns = active.repository.listRunsByOwner(session);
            const items = enabled ? ownerRuns.flatMap((run) => {
                const queueExpired = active.runService.isQueueExpired(run, now);
                const health = healthOf(active, run, now).health;
                const dispatch = active.executionDispatch.requestFor(run);
                const kind = queueExpired ? 'claim_expired'
                    : run.status === 'queued' && (dispatch?.dispatchStatus === 'unknown' || dispatch?.dispatchStatus === 'sending') ? 'dispatch_unknown'
                        : run.status === 'queued' && dispatch?.dispatchStatus === 'rejected' ? 'dispatch_rejected'
                            : run.status === 'succeeded' || run.status === 'failed' || run.status === 'interrupted' || run.status === 'blocked' ? run.status
                                : health === 'suspected_stale' || health === 'timeout' ? health : null;
                if (!kind)
                    return [];
                const at = kind.startsWith('dispatch_') && dispatch ? dispatch.updatedAt
                    : queueExpired ? run.leaseExpiresAt ?? run.updatedAt
                        : run.finishedAt ?? run.staleDetectedAt ?? run.updatedAt;
                return [{ id: [run.runId, kind, at].join(':'), kind, at, taskId: run.taskId, runId: run.runId,
                        title: run.templateSnapshot.title }];
            }) : [];
            if (enabled) {
                for (const op of active.repository.listScheduleOps()) {
                    if (op.ownerSessionId !== session || (op.status !== 'failed_needs_user' && op.status !== 'reconciling'))
                        continue;
                    const task = active.repository.getTask(op.taskId);
                    if (task?.ownerSessionId !== session)
                        continue;
                    items.push({ id: [op.operationId, 'schedule_review', op.updatedAt].join(':'), kind: 'schedule_review',
                        at: op.updatedAt, taskId: op.taskId, runId: null, title: task.title });
                }
            }
            items.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
            return { enabled, items: items.slice(0, limit), total: items.length,
                boardRefreshSeconds: active.config.boardRefreshSeconds.get(),
                hasActiveRuns: enabled && ownerRuns.some(run => active.runService.isLiveRun(run, now)) };
        });
    };
}
function actionRoute(engine, admitWrite, admitPreview) {
    return async (req, res) => {
        await handle(res, async () => {
            if (req.method !== 'POST')
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '该接口只接受 POST');
            const body = await readBody(req, 640 * 1024, operationBodyLimit);
            const session = requireSession(typeof body.session === 'string' ? body.session : undefined);
            if (body.action === 'preview-draft') {
                admitPreview(session);
                return previewDraft(body.timing, body.count);
            }
            const taskId = requireParam(typeof body.taskId === 'string' ? body.taskId : undefined, 'taskId');
            if (body.action === 'configure-schedule' && body.operation === 'preview')
                admitPreview(session);
            else
                admitWrite(session);
            const action = requireParam(typeof body.action === 'string' ? body.action : undefined, 'action');
            const expectedRevision = typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined;
            const active = engine();
            await active.waitReady();
            if (['pause', 'resume', 'archive'].includes(action) && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
                throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '缺少有效任务版本，请刷新后重试。');
            }
            if (action === 'configure-schedule')
                return configureBoardSchedule(active, session, taskId, body);
            if (action === 'update-task' || action === 'copy-task' || action === 'set-tags' || action === 'set-favorite') {
                const task = await editBoardTask(active, session, taskId, action, body);
                return { taskId: task.taskId, revision: task.revision, status: task.status };
            }
            if (action === 'pause' || action === 'resume') {
                const result = await active.taskService.update({
                    sessionId: session,
                    taskId,
                    expectedRevision: expectedRevision,
                    status: action === 'pause' ? 'paused' : 'active',
                });
                return { taskId: result.taskId, status: result.status, revision: result.revision };
            }
            if (action === 'archive') {
                const result = await active.taskService.archive({
                    sessionId: session,
                    taskId,
                    expectedRevision: expectedRevision,
                });
                return { taskId: result.taskId, status: result.status, revision: result.revision };
            }
            if (action === 'start-run' || action === 'dispatch-run') {
                const requestId = typeof body.requestId === 'string' ? body.requestId : '';
                if (!BOARD_REQUEST_ID.test(requestId))
                    throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '缺少有效的操作请求 ID。');
                await active.waitReady();
                if (action === 'start-run') {
                    if (expectedRevision === undefined || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
                        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '缺少有效任务版本，请刷新后重试。');
                    }
                    let runtimeInputs;
                    if (body.runtimeInputs !== undefined) {
                        const parsed = runtimeInputsSchema.safeParse(body.runtimeInputs);
                        if (!parsed.success)
                            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '运行参数格式无效。');
                        runtimeInputs = parsed.data;
                    }
                    return active.executionDispatch.start(session, taskId, expectedRevision, requestId, runtimeInputs);
                }
                if (body.confirmed !== true)
                    throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请先确认继续投递。');
                const runId = requireParam(typeof body.runId === 'string' ? body.runId : undefined, 'runId');
                return active.executionDispatch.retry(session, taskId, runId, requestId);
            }
            if (action === 'verify-run-liveness') {
                const decision = body.decision;
                const requestId = typeof body.requestId === 'string' ? body.requestId : '';
                const previewVersion = typeof body.previewVersion === 'string' ? body.previewVersion : '';
                const expectedGeneration = typeof body.expectedGeneration === 'number' ? body.expectedGeneration : -1;
                if (!livenessDecisions.includes(decision) || !BOARD_REQUEST_ID.test(requestId)
                    || !/^[a-f0-9]{64}$/.test(previewVersion) || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
                    throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '需要有效的核验记录和决定。');
                }
                await active.waitReady();
                return active.runService.verifyLiveness({ sessionId: session, taskId, decision, requestId, previewVersion,
                    runId: requireParam(typeof body.runId === 'string' ? body.runId : undefined, 'runId'),
                    expectedGeneration, confirmed: body.confirmed === true });
            }
            if (action === 'reconcile-schedule-op') {
                const operationId = typeof body.operationId === 'string' ? body.operationId : '';
                if (!/^[A-Za-z0-9_-]{4,64}$/.test(operationId) || expectedRevision === undefined
                    || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || body.confirmed !== true) {
                    throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请核对宿主规则并确认对账。');
                }
                const { task, op } = await active.taskService.retryScheduleOperation({
                    sessionId: session, taskId, operationId, expectedRevision, confirmed: true,
                });
                return { operationId: op.operationId, status: op.status, revision: task.revision, note: op.lastError ?? null };
            }
            if (action === 'cancel-queued-run') {
                const runId = requireParam(typeof body.runId === 'string' ? body.runId : undefined, 'runId');
                const run = await active.runService.cancelQueued(session, taskId, runId);
                return { runId: run.runId, status: run.status };
            }
            if (action === 'acknowledge-run-attention') {
                const runId = requireParam(typeof body.runId === 'string' ? body.runId : undefined, 'runId');
                const reason = requireParam(typeof body.reason === 'string' ? body.reason : undefined, 'reason');
                return active.runService.acknowledgeAttention(session, taskId, runId, reason);
            }
            if (action === 'review-schedule-test' || action === 'dismiss-schedule-test') {
                if (typeof body.previousTestId !== 'string' || typeof body.scheduleId !== 'string' || body.confirmed !== true
                    || !Number.isSafeInteger(expectedRevision))
                    throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请确认要核对的试触发。');
                return active.taskService.reviewScheduleTest({ sessionId: session, taskId, scheduleId: body.scheduleId,
                    previousTestId: body.previousTestId, expectedRevision: expectedRevision, dismiss: action === 'dismiss-schedule-test' });
            }
            if (action === 'schedule-test') {
                const scheduleId = typeof body.scheduleId === 'string' ? body.scheduleId : '';
                const requestId = typeof body.requestId === 'string' ? body.requestId : '';
                if (!scheduleId || scheduleId.length > 128 || !BOARD_REQUEST_ID.test(requestId)
                    || expectedRevision === undefined || !Number.isInteger(expectedRevision) || body.confirmed !== true) {
                    throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请先核对并确认试触发。');
                }
                const test = await active.taskService.testSchedule({
                    sessionId: session, taskId, scheduleId, expectedRevision, requestId, confirmed: true,
                    reviewToken: typeof body.reviewToken === 'string' ? body.reviewToken : undefined,
                    previousTestId: typeof body.previousTestId === 'string' ? body.previousTestId : undefined,
                });
                return { testId: test.testId, requestStatus: test.requestStatus };
            }
            if (action === 'resume-run') {
                const runId = requireParam(typeof body.runId === 'string' ? body.runId : undefined, 'runId');
                const previewVersion = typeof body.previewVersion === 'string' ? body.previewVersion : '';
                const requestId = typeof body.requestId === 'string' ? body.requestId : '';
                if (!/^[a-f0-9]{64}$/.test(previewVersion) || !BOARD_REQUEST_ID.test(requestId)) {
                    throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请先读取并确认恢复计划。');
                }
                const result = await active.runService.resume({
                    sessionId: session,
                    runId,
                    confirmation: typeof body.confirmation === 'string' ? body.confirmation : undefined,
                    board: { taskId, previewVersion, requestId },
                });
                return { runId: result.run.runId, status: result.run.status, resumesRunId: result.run.resumesRunId ?? null };
            }
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `未知操作 ${action}`);
        });
    };
}
// ------------------------------------------------------------- projections
function summarizeRun(engine, run, now) {
    const health = healthOf(engine, run, now);
    const queueExpired = engine.runService.isQueueExpired(run, now);
    return {
        runId: run.runId,
        taskId: run.taskId,
        taskRevision: run.taskRevision,
        title: run.templateSnapshot?.title ?? '',
        status: run.status,
        triggerType: run.triggerType,
        progress: run.progress,
        currentStepId: run.currentStepId ?? null,
        awaitingAgent: run.status === 'queued' && !queueExpired,
        queueExpired,
        requiredCompleted: run.requiredCompleted,
        requiredTotal: run.requiredTotal,
        startedAt: run.startedAt,
        claimedAt: run.claimedAt ?? null,
        queueWaitMs: run.claimedAt ? Math.max(0, Date.parse(run.claimedAt) - Date.parse(run.startedAt))
            : run.status === 'queued' ? Math.max(0, Math.min(now.getTime(), Date.parse(run.leaseExpiresAt ?? now.toISOString())) - Date.parse(run.startedAt))
                : null,
        executionMs: run.claimedAt && (run.finishedAt || run.status === 'running')
            ? Math.max(0, (run.finishedAt ? Date.parse(run.finishedAt) : now.getTime()) - Date.parse(run.claimedAt)) : null,
        dispatch: engine.executionDispatch.projection(run),
        updatedAt: run.updatedAt,
        finishedAt: run.finishedAt ?? null,
        lastHeartbeatAt: run.lastHeartbeatAt ?? null,
        manualAliveAt: run.manualAliveAt ?? null,
        leaseExpiresAt: run.leaseExpiresAt ?? null,
        staleDetectedAt: run.staleDetectedAt ?? null,
        interruptionReason: run.interruptionReason ?? null,
        livenessEvidence: run.livenessEvidence ?? null,
        interruptionDetectedAt: run.interruptionDetectedAt ?? null,
        interruptionRepairPending: run.interruptionRepairPending === true,
        livenessReview: run.livenessReview ? { decision: run.livenessReview.decision, at: run.livenessReview.at } : null,
        summary: boardText(run.summary),
        runtimeInputs: run.runtimeInputs
            ? Object.fromEntries(Object.entries(run.runtimeInputs).map(([k, v]) => [k, sanitizeMessage(v, 1000)]))
            : null,
        error: run.error ? { code: sanitizeMessage(run.error.code, 64), message: boardText(run.error.message) } : null,
        failureCategory: run.failureCategory ?? null,
        needsUserConfirmation: run.needsUserConfirmation ?? false,
        resumesRunId: run.resumesRunId ?? null,
        executionGeneration: run.executionGeneration ?? null,
        health: health.health,
        healthLabel: health.label,
        healthReasons: health.reasons,
        resumable: health.resumable,
    };
}
function boardText(value) {
    return value === undefined ? null : sanitizeMessage(value, 10000);
}
function stepView(step) {
    return {
        stepId: step.stepId,
        order: step.order,
        title: step.title,
        required: step.required,
        status: step.status,
        attempt: step.attempt,
        startedAt: step.startedAt ?? null,
        finishedAt: step.finishedAt ?? null,
        summary: boardText(step.summary),
        error: step.error ? { code: sanitizeMessage(step.error.code, 64), message: boardText(step.error.message) } : null,
        failureCategory: step.failureCategory ?? null,
        retryPolicy: step.retryPolicy ?? null,
        carryOverFromRunId: step.carryOverFromRunId ?? null,
    };
}
function healthOf(engine, run, now) {
    const health = runHealth(run, now, {
        timeoutMinutes: engine.config.defaultTimeoutMinutes.get(),
        staleMinutes: engine.config.staleRunAfterMinutes.get(),
    });
    return { ...health, label: HEALTH_LABELS[health.health] };
}
function scheduledRun(run) {
    if (!run)
        return null;
    const { runId, status, startedAt, finishedAt, occurrenceKey } = run;
    return { runId, status, startedAt, finishedAt: finishedAt ?? null, occurrenceVerified: Boolean(occurrenceKey) };
}
function query(req) {
    const url = new URL(String(req.url ?? '/'), 'http://127.0.0.1');
    return url.searchParams;
}
/** Session ids the host mints are opaque tokens; anything else is a bad request. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{6,128}$/;
function requireSession(value) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new TaskEngineError('TASK_PERMISSION_DENIED', '无法识别当前会话：请从 DSH 页面打开看板');
    }
    // SEC-05: a malformed selector must be rejected, not turned into a loose query
    // that could match an unintended owner.
    if (!SESSION_ID_PATTERN.test(value)) {
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '会话标识格式不合法：只接受宿主生成的字母数字标识');
    }
    return value;
}
function requireParam(value, field) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', `缺少参数 ${field}`);
    }
    return value;
}
function isTaskStatus(value) {
    return value === 'active' || value === 'paused' || value === 'archived';
}
function clampLimit(raw, fallback, max) {
    const value = raw === null ? Number.NaN : Number(raw);
    if (!Number.isFinite(value))
        return fallback;
    const rounded = Math.floor(value);
    if (rounded < 1)
        return 1;
    return rounded > max ? max : rounded;
}
function operationBodyLimit(body) {
    if (body.action === 'update-task')
        return 640 * 1024;
    if (body.action === 'configure-schedule' || body.action === 'preview-draft')
        return 64 * 1024;
    return 8 * 1024;
}
async function readBody(req, maxBytes = 64 * 1024, limitOf) {
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += buffer.length;
        if (length > maxBytes) {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请求体过大');
        }
        chunks.push(buffer);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (text.trim() === '')
        return {};
    try {
        const parsed = JSON.parse(text);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请求体必须是 JSON 对象');
        }
        const body = parsed;
        if (limitOf && length > limitOf(body))
            throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '此操作的请求体过大');
        return body;
    }
    catch (error) {
        if (error instanceof TaskEngineError)
            throw error;
        throw new TaskEngineError('TASK_INVALID_ARGUMENTS', '请求体不是合法 JSON');
    }
}
async function handle(res, work) {
    try {
        const value = await work();
        writeJson(res, 200, { success: true, ...value });
    }
    catch (error) {
        const payload = toErrorPayload(error);
        const status = payload.code === 'TASK_RATE_LIMITED' ? 429
            : payload.code === 'TASK_PERMISSION_DENIED' ? 403
                : payload.code.endsWith('NOT_FOUND') ? 404
                    : ['TASK_REVISION_CONFLICT', 'TASK_ALREADY_RUNNING', 'TASK_REQUEST_CONFLICT', 'TASK_LIVENESS_CHANGED'].includes(payload.code) ? 409
                        : ['TASK_STORAGE_ERROR', 'TASK_INTERNAL_ERROR'].includes(payload.code) ? 500
                            : payload.code === 'TASK_SCHEDULE_UNAVAILABLE' ? 503 : 400;
        if (status === 429) {
            const retryAfter = error instanceof TaskEngineError && typeof error.details?.retryAfterSeconds === 'number'
                ? Math.max(1, Math.ceil(error.details.retryAfterSeconds))
                : 1;
            res.setHeader?.('retry-after', String(retryAfter));
        }
        writeJson(res, status, { success: false, error: payload });
    }
}
function writeJson(res, status, body) {
    const text = JSON.stringify(body);
    res.statusCode = status;
    res.setHeader?.('content-type', 'application/json; charset=utf-8');
    res.setHeader?.('cache-control', 'no-store');
    res.setHeader?.('x-content-type-options', 'nosniff');
    res.end?.(text);
}
