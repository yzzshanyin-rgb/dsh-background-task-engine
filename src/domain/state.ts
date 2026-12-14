/**
 * Status machines and the derived health of a run.
 *
 * Nothing here touches storage: these are pure predicates so the same rules can
 * be applied inside a `table.update` mutator (where the read and the write are
 * one atomic step) and in plain validation before a write.
 */

import type { RunStatus, StepStatus, TaskStatus } from './records.js';
import type { RunStepRecord } from './records.js';

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ['queued', 'running'];
export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ['succeeded', 'failed', 'interrupted', 'skipped'];
export const RESUMABLE_RUN_STATUSES: readonly RunStatus[] = ['failed', 'interrupted', 'blocked'];
/** Statuses that hold a concurrency slot. */
export const OCCUPYING_RUN_STATUSES: readonly RunStatus[] = ACTIVE_RUN_STATUSES;

export function isRunStatus(value: unknown): value is RunStatus {
  return value === 'queued' || value === 'running' || value === 'blocked'
    || value === 'succeeded' || value === 'failed' || value === 'interrupted' || value === 'skipped';
}

export function isStepStatus(value: unknown): value is StepStatus {
  return value === 'pending' || value === 'running' || value === 'completed'
    || value === 'failed' || value === 'skipped';
}

export function isTaskStatus(value: unknown): value is TaskStatus {
  return value === 'active' || value === 'paused' || value === 'archived';
}

export function isTerminalRun(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

export function isActiveRun(status: RunStatus): boolean {
  return ACTIVE_RUN_STATUSES.includes(status);
}

/** A run that still occupies a concurrency slot. */
export function occupiesSlot(status: RunStatus): boolean {
  return OCCUPYING_RUN_STATUSES.includes(status);
}

const RUN_TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  queued: ['running', 'interrupted', 'skipped', 'failed'],
  running: ['succeeded', 'failed', 'blocked', 'interrupted'],
  // A blocked run may still settle either way once the agent or the user
  // answers the question that blocked it; it may never silently resume.
  blocked: ['failed', 'interrupted'],
  succeeded: [],
  failed: [],
  interrupted: [],
  skipped: [],
};

const STEP_TRANSITIONS: Record<StepStatus, readonly StepStatus[]> = {
  pending: ['running', 'skipped', 'failed'],
  running: ['completed', 'failed', 'skipped'],
  completed: [],
  failed: [],
  skipped: [],
};

export type TransitionProblem =
  | { kind: 'already-finished' }
  | { kind: 'same-status' }
  | { kind: 'illegal'; from: RunStatus | StepStatus; to: RunStatus | StepStatus };

export function runTransitionProblem(from: RunStatus, to: RunStatus): TransitionProblem | undefined {
  if (isTerminalRun(from)) return { kind: 'already-finished' };
  if (from === to) return { kind: 'same-status' };
  if (!RUN_TRANSITIONS[from].includes(to)) return { kind: 'illegal', from, to };
  return undefined;
}

export function stepTransitionProblem(from: StepStatus, to: StepStatus): TransitionProblem | undefined {
  if (from === to) return { kind: 'same-status' };
  if (!STEP_TRANSITIONS[from].includes(to)) return { kind: 'illegal', from, to };
  return undefined;
}

// ---------------------------------------------------------------------------
// Step ordering
// ---------------------------------------------------------------------------

export function orderedSteps(steps: RunStepRecord[]): RunStepRecord[] {
  return [...steps].sort((a, b) => a.order - b.order);
}

/** The first step that is not settled, i.e. where execution continues. */
export function firstPendingStep(steps: RunStepRecord[]): RunStepRecord | undefined {
  return orderedSteps(steps).find((step) => step.status === 'pending' || step.status === 'running');
}

/**
 * Problems that prevent `stepId` from being started now.
 *
 * A step may start only when every earlier step is settled (completed or
 * skipped). The check reads the step rows themselves rather than a cached
 * cursor, so a stale cache cannot reorder work.
 */
export function startBlockers(steps: RunStepRecord[], stepId: string): RunStepRecord[] {
  const target = steps.find((step) => step.stepId === stepId);
  if (target === undefined) return [];
  return orderedSteps(steps).filter((step) => step.order < target.order
    && step.status !== 'completed' && step.status !== 'skipped');
}

type SnapshotStep = Pick<RunStepRecord, 'stepId' | 'required'>;

export function inspectSnapshotSteps(snapshot: readonly SnapshotStep[], stored: readonly RunStepRecord[]) {
  const byId = new Map(stored.map(step => [step.stepId, step]));
  const required = snapshot.filter(step => step.required);
  const missing = snapshot.filter(step => !byId.has(step.stepId));
  const unsettled = required.filter(step => byId.get(step.stepId)?.status !== 'completed');
  const total = required.length;
  const done = total - unsettled.length;
  return { missing, unsettled, progress: { done, total, percent: total === 0 ? 100 : Math.floor(done * 100 / total) } };
}

/** `{done, total}` over required steps; failed and skipped never count as done. */
export function requiredProgress(steps: RunStepRecord[]): { done: number; total: number; percent: number } {
  const required = steps.filter((step) => step.required);
  const done = required.filter((step) => step.status === 'completed').length;
  const total = required.length;
  const percent = total === 0 ? 100 : Math.floor((done / total) * 100);
  return { done, total, percent };
}

/** Required steps that still prevent a run from being reported as succeeded. */
export function unsettledRequiredSteps(steps: RunStepRecord[]): RunStepRecord[] {
  return orderedSteps(steps).filter((step) => step.required && step.status !== 'completed');
}

export function failedSteps(steps: RunStepRecord[]): RunStepRecord[] {
  return orderedSteps(steps).filter((step) => step.status === 'failed');
}

// ---------------------------------------------------------------------------
// Derived health
// ---------------------------------------------------------------------------

/**
 * How a run looks to a human right now.
 *
 * A run's stored status is not enough: a `running` run whose executor died and
 * a `running` run that is simply slow look identical in storage. These states
 * are derived on read and never persisted as the run's status, because "the
 * heartbeat stopped" is not the same fact as "the work stopped".
 */
export type RunHealth =
  | 'normal'
  | 'awaiting_claim'
  | 'claim_expired'
  | 'timeout'
  | 'suspected_stale'
  | 'interrupted'
  | 'awaiting_confirmation'
  | 'blocked'
  | 'finished';

export interface RunHealthInput {
  status: RunStatus;
  startedAt: string;
  updatedAt?: string;
  claimedAt?: string;
  lastHeartbeatAt?: string;
  manualAliveAt?: string;
  leaseExpiresAt?: string;
  staleDetectedAt?: string;
  needsUserConfirmation?: boolean;
}

export interface RunHealthResult {
  health: RunHealth;
  /** Human-readable reasons, newest first. Safe to show: no paths, no stack. */
  reasons: string[];
  /** True when the run may be resumed right now (subject to confirmation). */
  resumable: boolean;
  /** True when resuming would repeat work that may already have taken effect. */
  needsConfirmation: boolean;
}

const MINUTE_MS = 60_000;

export function runTimeoutBase(run: Pick<RunHealthInput, 'startedAt' | 'claimedAt' | 'manualAliveAt'>): number {
  const claimedAt = Date.parse(run.claimedAt ?? '');
  const executionStart = Number.isFinite(claimedAt) ? claimedAt : Date.parse(run.startedAt);
  const confirmedAt = Date.parse(run.manualAliveAt ?? '');
  return Number.isFinite(confirmedAt) ? Math.max(executionStart, confirmedAt) : executionStart;
}

/** Queue expiry is not lost executor contact: nothing has been claimed yet. */
export function isClaimExpired(run: RunHealthInput, now: Date, staleMinutes: number): boolean {
  if (run.status !== 'queued') return false;
  return run.leaseExpiresAt !== undefined
    ? Date.parse(run.leaseExpiresAt) <= now.getTime()
    : now.getTime() - Date.parse(run.updatedAt ?? run.startedAt) > staleMinutes * MINUTE_MS;
}

export function runHealth(
  run: RunHealthInput,
  now: Date,
  limits: { timeoutMinutes: number; staleMinutes: number },
): RunHealthResult {
  const reasons: string[] = [];
  if (isTerminalRun(run.status)) {
    if (run.status === 'interrupted') reasons.push('执行被中断，旧的执行实例已失效。');
    if (run.status === 'failed') reasons.push('执行失败，可人工恢复。');
    return {
      health: run.status === 'interrupted' ? 'interrupted' : 'finished',
      reasons,
      resumable: RESUMABLE_RUN_STATUSES.includes(run.status),
      needsConfirmation: run.needsUserConfirmation === true,
    };
  }

  if (run.status === 'blocked') {
    return {
      health: 'blocked',
      reasons: ['执行被阻塞，等待补充输入或权限。'],
      resumable: true,
      needsConfirmation: run.needsUserConfirmation === true,
    };
  }

  if (run.status === 'queued') {
    const expired = isClaimExpired(run, now, limits.staleMinutes);
    return { health: expired ? 'claim_expired' : 'awaiting_claim',
      reasons: expired ? ['排队运行超过认领期限，尚未开始执行。'] : [],
      resumable: false, needsConfirmation: false };
  }

  const lastSignal = run.manualAliveAt && (!run.lastHeartbeatAt || run.manualAliveAt > run.lastHeartbeatAt)
    ? run.manualAliveAt : run.lastHeartbeatAt;
  if (run.staleDetectedAt && (!lastSignal || run.staleDetectedAt >= lastSignal)) {
    return { health: 'suspected_stale', reasons: ['健康检查发现执行方无近期活动，等待核验。'],
      resumable: false, needsConfirmation: true };
  }

  if (lastSignal !== undefined) {
    const silentMinutes = (now.getTime() - Date.parse(lastSignal)) / MINUTE_MS;
    if (Number.isFinite(silentMinutes) && silentMinutes > limits.staleMinutes) {
      reasons.push(`已 ${Math.round(silentMinutes)} 分钟没有心跳，疑似失联（待核验）。`);
      return { health: 'suspected_stale', reasons, resumable: false, needsConfirmation: true };
    }
  }

  if (run.leaseExpiresAt !== undefined) {
    const leaseLeft = Date.parse(run.leaseExpiresAt) - now.getTime();
    if (Number.isFinite(leaseLeft) && leaseLeft <= 0) {
      reasons.push('执行租约已过期，需要人工确认后才能恢复。');
      return { health: 'suspected_stale', reasons, resumable: false, needsConfirmation: true };
    }
  }

  const ageMinutes = (now.getTime() - runTimeoutBase(run)) / MINUTE_MS;
  if (Number.isFinite(ageMinutes) && ageMinutes > limits.timeoutMinutes) {
    reasons.push(`距认领（旧记录为开始）或最近一次人工确认已过 ${Math.round(ageMinutes)} 分钟，超过配置的运行上限 ${limits.timeoutMinutes} 分钟。`);
    return { health: 'timeout', reasons, resumable: false, needsConfirmation: false };
  }

  if (run.needsUserConfirmation === true) {
    return { health: 'awaiting_confirmation', reasons, resumable: true, needsConfirmation: true };
  }

  return { health: 'normal', reasons, resumable: false, needsConfirmation: false };
}

export const HEALTH_LABELS: Record<RunHealth, string> = {
  normal: '运行中',
  awaiting_claim: '等待认领',
  claim_expired: '认领已过期',
  timeout: '已超时',
  suspected_stale: '疑似失联',
  interrupted: '已中断',
  awaiting_confirmation: '等待确认',
  blocked: '已阻塞',
  finished: '已结束',
};
