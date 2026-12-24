/**
 * Persisted record shapes.
 *
 * Every record is parsed on write and re-parsed by the storage domain on load,
 * so the zod schema here is the single source of truth for what may be stored.
 * Fields added after 1.1.1 are optional with described defaults: a record
 * written by an older version must load unchanged, and must never be
 * reinterpreted as stale, interrupted, or failed just because the new fields
 * are absent.
 */

import { z } from 'zod';
import { parseInstant } from '../utils/occurrence.js';
import { CONFIG_LIMITS } from '../config.js';

/** Bumped when the stored shape changes; migrations bring older rows forward. */
export const SCHEMA_VERSION = 2;

/**
 * Storage unit name. The host's backend accepts `^[a-z][a-z0-9_]*$` only,
 * which rules out the hyphenated package name.
 */
export const DOMAIN_NAME = 'dsh_background_task_engine';

export const TASK_STATUSES = ['active', 'paused', 'archived'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const FINISH_STATUSES = ['succeeded','failed','blocked','interrupted'] as const;
export const RUN_STATUSES = [
  'queued',
  'running',
  'blocked',
  'succeeded',
  'failed',
  'interrupted',
  'skipped',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const STEP_STATUSES = ['pending', 'running', 'completed', 'failed', 'skipped'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

export const TRIGGER_TYPES = ['manual', 'schedule'] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

/**
 * How a step may be retried after a failure.
 *
 * The plugin never decides this from the instruction text: `manual_only` is the
 * conservative default for steps that touch the outside world, and only the
 * author of the task may lower it.
 */
export const RETRY_POLICIES = ['safe_retry', 'verify_before_retry', 'manual_only'] as const;
export type RetryPolicy = (typeof RETRY_POLICIES)[number];

/** Coarse cause of a failure, surfaced to the agent and the UI. */
export const FAILURE_CATEGORIES = [
  'agent_error',
  'tool_error',
  'timeout',
  'permission',
  'missing_input',
  'external_side_effect',
  'unknown',
] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

/** What a schedule operation asked for, recorded before the host is touched. */
export const SCHEDULE_ACTIONS = ['create', 'update', 'pause', 'resume', 'delete'] as const;
export type ScheduleAction = (typeof SCHEDULE_ACTIONS)[number];

/**
 * Journal state of one schedule mutation.
 *
 * `pending` exists before the host call, so a crash in between is visible on
 * the next boot instead of silently half-applied. `reconciling` means the
 * startup pass could not settle it without guessing.
 */
export const SCHEDULE_OP_STATUSES = ['pending', 'processing', 'succeeded', 'failed', 'reconciling', 'failed_needs_user'] as const;
export type ScheduleOpStatus = (typeof SCHEDULE_OP_STATUSES)[number];

export const idSchema = z.string().min(4).max(64);
export const timestampSchema = z.string().min(20).max(40);

export const stepErrorSchema = z.object({
  code: z.string().min(1).max(64),
  message: z.string().min(1).max(2000),
});
export type StepError = z.infer<typeof stepErrorSchema>;

export const stepDefinitionSchema = z.object({
  stepId: idSchema,
  title: z.string().min(1).max(120),
  instruction: z.string().min(1).max(8000),
  completionCriteria: z.string().max(4000).optional(),
  order: z.number().int().min(1).max(10),
  required: z.boolean(),
  /** Absent on rows written before 1.2.0 — read as {@link DEFAULT_RETRY_POLICY}. */
  retryPolicy: z.enum(RETRY_POLICIES).optional(),
});
export type StepDefinition = z.infer<typeof stepDefinitionSchema>;

export const DEFAULT_RETRY_POLICY: RetryPolicy = 'verify_before_retry';

const protectionTime = timestampSchema.refine(value => parseInstant(value) !== null);
export const scheduleRefSchema = z.object({
  scheduleId: z.string().min(1).max(128),
  timingKind: z.string().min(1).max(32),
  timing: z.record(z.string(), z.unknown()),
  state: z.enum(['active', 'paused', 'unlinked']),
  title: z.string().max(120),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  lastError: z.string().max(2000).optional(),
  /** Wall clock the next occurrence is expected at, when the host reports one. */
  nextRunAt: timestampSchema.optional(),
  /** After reactivating a paused managed rule, do not accept earlier deliveries. */
  replayFloorAt: protectionTime.optional(),
  acceptOccurrencesFrom: protectionTime.optional(),
  /** IANA zone the timing was authored in; the host keeps it per timing kind. */
  timeZone: z.string().max(64).optional(),
});
export type ScheduleRef = z.infer<typeof scheduleRefSchema>;

export function invalidProtection(ref: ScheduleRef | undefined): boolean {
  return [ref?.replayFloorAt, ref?.acceptOccurrencesFrom].some(v => v !== undefined && !parseInstant(v));
}

export const MAX_RETIRED_SCHEDULE_IDS = 500;

export const taskInputSpecSchema = z.object({
  key: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/),
  label: z.string().trim().min(1).max(40),
  description: z.string().trim().max(120).optional(),
  defaultValue: z.string().max(500).optional(),
  required: z.boolean(),
});
export type TaskInputSpec = z.infer<typeof taskInputSpecSchema>;

export const runtimeInputsSchema = z.record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/), z.string().max(1000));
export type RuntimeInputs = z.infer<typeof runtimeInputsSchema>;

export const taskRecordSchema = z.object({
  taskId: idSchema,
  title: z.string().min(2).max(80),
  description: z.string().max(2000).optional(),
  favorite: z.boolean().optional(),
  tags: z.array(z.string().min(1).max(20)).max(10).optional(),
  inputs: z.array(taskInputSpecSchema).max(5).optional(),
  boardCreation: z.object({
    requestId: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  }).optional(),
  status: z.enum(TASK_STATUSES),
  revision: z.number().int().min(1),
  ownerSessionId: z.string().min(1).max(128),
  steps: z.array(stepDefinitionSchema).min(1).max(10),
  scheduleRef: scheduleRefSchema.optional(),
  /** Durable, task-scoped evidence; schedule operation history can be pruned. */
  retiredScheduleIds: z.array(z.string().min(1).max(128)).optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  schemaVersion: z.number().int().min(0),
});
export type TaskRecord = z.infer<typeof taskRecordSchema>;

export const templateSnapshotSchema = z.object({
  revision: z.number().int().min(1),
  title: z.string().min(2).max(80),
  steps: z.array(stepDefinitionSchema).min(1).max(10),
});
export type TemplateSnapshot = z.infer<typeof templateSnapshotSchema>;

/** The user's confirmation that re-running a run may repeat external effects. */
export const recoveryConfirmationSchema = z.object({
  sourceRunId: idSchema,
  failedStepIds: z.array(z.string().min(1).max(64)).max(10),
  confirmedAt: timestampSchema,
  confirmationNote: z.string().max(2000).optional(),
});
export type RecoveryConfirmation = z.infer<typeof recoveryConfirmationSchema>;

export const runArtifactSchema = z.object({
  kind: z.enum(['https_url', 'host_file']),
  label: z.string().trim().min(1).max(120),
  ref: z.string().trim().min(1).max(2048),
}).superRefine((artifact, ctx) => {
  const invalid = () => ctx.addIssue({ code: 'custom', path: ['ref'], message: '产出引用不可用或含访问凭证' });
  if (artifact.kind === 'host_file') {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,511}$/.test(artifact.ref) || artifact.ref.includes('..')) invalid();
    return;
  }
  try {
    const url = new URL(artifact.ref);
    const secretKey = /token|signature|credential|secret|password|auth|api.?key|access.?key|^sig$|^code$/i;
    if (!/^https:\/\//i.test(artifact.ref) || url.protocol !== 'https:' || !url.hostname || url.username || url.password
      || /[\u0000-\u0020\u007f]/.test(artifact.ref)
      || [...url.searchParams.keys()].some(key => secretKey.test(key))
      || secretKey.test(url.hash)) invalid();
  } catch {
    invalid();
  }
});
export const runArtifactsSchema = z.array(runArtifactSchema).max(5);
export type RunArtifact = z.infer<typeof runArtifactSchema>;

export const livenessDecisions = ['executor_running', 'unconfirmed', 'executor_stopped'] as const
export type LivenessDecision = (typeof livenessDecisions)[number]

export const engineInstanceSchema = z.object({
  instanceId: idSchema,
  startedAt: timestampSchema,
  stoppedAt: timestampSchema.optional(),
  shutdownType: z.enum(['graceful', 'unknown']),
})
export type EngineInstanceRecord = z.infer<typeof engineInstanceSchema>

export const runRecordSchema = z.object({
  runId: idSchema,
  taskId: idSchema,
  taskRevision: z.number().int().min(1),
  taskOwnerSessionId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
  status: z.enum(RUN_STATUSES),
  triggerType: z.enum(TRIGGER_TYPES),
  scheduleId: z.string().max(128).optional(),
  occurrenceKey: z.string().max(256).optional(),
  idempotencyKey: z.string().max(300).optional(),
  currentStepId: z.string().max(64).optional(),
  progress: z.number().int().min(0).max(100),
  requiredTotal: z.number().int().min(0),
  requiredCompleted: z.number().int().min(0),
  totalSteps: z.number().int().min(1).max(10),
  startedAt: timestampSchema,
  claimedAt: timestampSchema.optional(),
  engineInstanceId: idSchema.optional(),
  executorIdentity: z.string().min(1).max(256).optional(),
  livenessVersion: z.number().int().min(0).optional(),
  manualAliveAt: timestampSchema.optional(),
  interruptionReason: z.enum(['executor_terminated', 'claim_expired', 'user_confirmed', 'agent_reported']).optional(),
  livenessEvidence: z.enum(['heartbeat', 'host_confirmed', 'user_confirmed', 'unverified']).optional(),
  interruptionDetectedAt: timestampSchema.optional(),
  pruneCutoff: protectionTime.optional(),
  interruptionRepairPending: z.boolean().optional(),
  livenessReview: z.object({
    decision: z.enum(livenessDecisions),
    requestId: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/),
    expectedGeneration: z.number().int().min(0),
    previewVersion: z.string().regex(/^[a-f0-9]{64}$/),
    at: timestampSchema,
  }).optional(),
  boardRequestId: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/).optional(),
  updatedAt: timestampSchema,
  finishedAt: timestampSchema.optional(),
  summary: z.string().max(20000).optional(),
  error: stepErrorSchema.optional(),
  artifacts: runArtifactsSchema.optional(),
  runtimeInputs: runtimeInputsSchema.optional(),
  attentionAcknowledged: z.object({
    reason: z.enum(['failed', 'interrupted']),
    acknowledgedAt: timestampSchema,
  }).optional(),
  resumesRunId: idSchema.optional(),
  /** Compact recovery receipt retained on the source when a successor ages out. */
  recoveryCheckpoint: z.object({ runId: idSchema, claimed: z.boolean() }).optional(),
  /** Version of a recovery plan confirmed on the task board. */
  boardRecoveryPreview: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  templateSnapshot: templateSnapshotSchema,
  schemaVersion: z.number().int().min(0),

  // ---- 1.2.0 liveness. Absent on older rows, and absence means "unknown",
  // never "expired": a run written by 1.1.1 must not be marked interrupted
  // merely because it has no heartbeat.
  /** Last heartbeat or step report accepted for this run. */
  lastHeartbeatAt: timestampSchema.optional(),
  /** Wall clock after which the run's execution credential is assumed dead. */
  leaseExpiresAt: timestampSchema.optional(),
  /** Credential handed to the agent that owns this execution. */
  executionToken: z.string().max(128).optional(),
  requiresExecutionToken: z.boolean().optional(),
  /** Increments when the same logical work is re-adopted by a new execution. */
  executionGeneration: z.number().int().min(1).optional(),
  /** First time the engine suspected the run had lost its executor. */
  staleDetectedAt: timestampSchema.optional(),
  /** Coarse cause, populated on failure/interruption. */
  failureCategory: z.enum(FAILURE_CATEGORIES).optional(),
  /** True when resuming would repeat work that may already have taken effect. */
  needsUserConfirmation: z.boolean().optional(),
  /** The confirmation this run was started with, if any. */
  recoveryConfirmation: recoveryConfirmationSchema.optional(),
});
export type RunRecord = z.infer<typeof runRecordSchema>;

export const runStepRecordSchema = z.object({
  runId: idSchema,
  stepId: idSchema,
  taskId: idSchema,
  order: z.number().int().min(1).max(10),
  title: z.string().min(1).max(120),
  required: z.boolean(),
  status: z.enum(STEP_STATUSES),
  attempt: z.number().int().min(0).max(100),
  startedAt: timestampSchema.optional(),
  finishedAt: timestampSchema.optional(),
  summary: z.string().max(CONFIG_LIMITS.maxSummaryChars.max).optional(),
  error: stepErrorSchema.optional(),
  carryOverFromRunId: idSchema.optional(),
  updatedAt: timestampSchema,
  /** 1.2.0: why this step failed, and how it may be retried. */
  failureCategory: z.enum(FAILURE_CATEGORIES).optional(),
  retryPolicy: z.enum(RETRY_POLICIES).optional(),
  lastHeartbeatAt: timestampSchema.optional(),
});
export type RunStepRecord = z.infer<typeof runStepRecordSchema>;

/**
 * Idempotency reservation.
 *
 * Written before the run row so two concurrent triggers with the same key
 * cannot both create a run, and removed when the creation fails so a retry is
 * possible. `state: 'committed'` means the run exists.
 */
export const idempotencyRecordSchema = z.object({
  taskId: idSchema,
  idempotencyKey: z.string().min(1).max(300),
  ownerSessionId: z.string().min(1).max(128),
  state: z.enum(['reserved', 'committed']),
  runId: idSchema.optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type IdempotencyRecord = z.infer<typeof idempotencyRecordSchema>;

/**
 * Concurrency accounting: one row per non-terminal run.
 *
 * Counting the index is O(active runs); scanning every run to count them is
 * not, and the PRD's 50k-run dataset makes the difference observable. The
 * index is rebuilt from persisted runs on boot, so a crash cannot leak a slot.
 */
export const activeRunRecordSchema = z.object({
  runId: idSchema,
  taskId: idSchema,
  ownerSessionId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
  startedAt: timestampSchema,
  leaseExpiresAt: timestampSchema.optional(),
});
export type ActiveRunRecord = z.infer<typeof activeRunRecordSchema>;

/**
 * Per-task index used for in-memory keyset pagination.
 *
 * The host KV exposes iteration. The task prefix filters unrelated runs,
 * and the run ID breaks ties when runs share a millisecond.
 */
export const runIndexRecordSchema = z.object({
  runId: idSchema,
  taskId: idSchema,
  ownerSessionId: z.string().min(1).max(128),
  status: z.enum(RUN_STATUSES),
  startedAt: timestampSchema,
});
export type RunIndexRecord = z.infer<typeof runIndexRecordSchema>;

/** One journal row per schedule mutation, so a half-applied change is visible. */
export const scheduleOpRecordSchema = z.object({
  operationId: idSchema,
  taskId: idSchema,
  ownerSessionId: z.string().min(1).max(128),
  scheduleId: z.string().max(128).optional(),
  action: z.enum(SCHEDULE_ACTIONS),
  status: z.enum(SCHEDULE_OP_STATUSES),
  /** Local revision when the request was issued. Older rows have no revision proof. */
  taskRevision: z.number().int().positive().optional(),
  /** A coupled task update or archive must be retried by its original caller. */
  taskStatus: z.enum(TASK_STATUSES).optional(),
  /** Timing the operation was asked to install. */
  timing: z.record(z.string(), z.unknown()).optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  lastError: z.string().max(2000).optional(),
  reconcileAttempts: z.number().int().min(0).optional(),
  /** Set when reconciliation settled the row, for the audit trail. */
  reconciledAt: timestampSchema.optional(),
});
export type ScheduleOpRecord = z.infer<typeof scheduleOpRecordSchema>;

export const globalStateSchema = z.object({
  schemaVersion: z.number().int().min(0),
  appliedMigrations: z.record(z.string(), z.string()),
  lastRecoveryScanAt: timestampSchema.optional(),
  lastPruneAt: timestampSchema.optional(),
  /** Last time the schedule journal was reconciled. */
  lastScheduleReconcileAt: timestampSchema.optional(),
});
export type GlobalState = z.infer<typeof globalStateSchema>;

export const scheduleTestSchema = z.object({
  testId: z.string().max(260),
  taskId: idSchema,
  ownerSessionId: z.string().max(128),
  scheduleId: z.string().max(128),
  requestId: z.string().max(100),
  requestedAt: timestampSchema,
  requestStatus: z.enum(['requesting', 'accepted', 'pending', 'rejected', 'uncertain']),
  dismissedAt: timestampSchema.optional(),
  reusesTestId: z.string().max(260).optional(),
  occurrenceKey: z.string().max(256).optional(),
  deliveredAt: timestampSchema.optional(),
  errorCode: z.string().optional(),
});
export type ScheduleTest = z.infer<typeof scheduleTestSchema>;

export const boardRunRequestSchema = z.object({
  ownerSessionId: z.string().min(1).max(128),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/),
  taskId: idSchema,
  expectedRevision: z.number().int().positive(),
  runId: idSchema.optional(),
  runtimeInputs: runtimeInputsSchema.optional(),
  dispatchStatus: z.enum(['pending', 'sending', 'accepted', 'rejected', 'unknown', 'unavailable']),
  dispatchAttempts: z.array(z.string().regex(/^[A-Za-z0-9_-]{8,100}$/)).max(20),
  hostMessageId: z.string().min(1).max(256).optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type BoardRunRequest = z.infer<typeof boardRunRequestSchema>;

export const TABLES = {
  tasks: 'tasks',
  runs: 'task_runs',
  steps: 'task_run_steps',
  idempotency: 'idempotency',
  activeRuns: 'active_runs',
  runIndex: 'run_index',
  scheduleOps: 'schedule_ops',
  scheduleTests: 'schedule_tests',
  boardRuns: 'board_run_requests',
  engineInstances: 'engine_instances',
  meta: 'meta',
} as const;

/** `${runId}/${stepId}` — the composite key of the step table. */
export function stepKey(runId: string, stepId: string): string {
  return `${runId}/${stepId}`;
}

/** `${taskId}/${startedAt}/${runId}` — sortable per-task run index key. */
export function runIndexKey(taskId: string, startedAt: string, runId: string): string {
  return `${taskId}/${startedAt}/${runId}`;
}

/** `${taskId}/${idempotencyKey}` — one reservation per key per task. */
export function idempotencyKeyOf(taskId: string, idempotencyKey: string): string {
  return `${taskId}/${idempotencyKey}`;
}

/** Keep the newest retired schedule IDs bounded on the task record. */
export function appendRetiredScheduleId(existing: readonly string[] | undefined, scheduleId: string): string[] {
  const deduped = (existing ?? []).filter((id) => id !== scheduleId);
  deduped.push(scheduleId);
  return deduped.length > MAX_RETIRED_SCHEDULE_IDS
    ? deduped.slice(deduped.length - MAX_RETIRED_SCHEDULE_IDS)
    : deduped;
}
