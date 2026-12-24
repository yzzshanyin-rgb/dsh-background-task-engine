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
/** Bumped when the stored shape changes; migrations bring older rows forward. */
export declare const SCHEMA_VERSION = 2;
/**
 * Storage unit name. The host's backend accepts `^[a-z][a-z0-9_]*$` only,
 * which rules out the hyphenated package name.
 */
export declare const DOMAIN_NAME = "dsh_background_task_engine";
export declare const TASK_STATUSES: readonly ["active", "paused", "archived"];
export type TaskStatus = (typeof TASK_STATUSES)[number];
export declare const FINISH_STATUSES: readonly ["succeeded", "failed", "blocked", "interrupted"];
export declare const RUN_STATUSES: readonly ["queued", "running", "blocked", "succeeded", "failed", "interrupted", "skipped"];
export type RunStatus = (typeof RUN_STATUSES)[number];
export declare const STEP_STATUSES: readonly ["pending", "running", "completed", "failed", "skipped"];
export type StepStatus = (typeof STEP_STATUSES)[number];
export declare const TRIGGER_TYPES: readonly ["manual", "schedule"];
export type TriggerType = (typeof TRIGGER_TYPES)[number];
/**
 * How a step may be retried after a failure.
 *
 * The plugin never decides this from the instruction text: `manual_only` is the
 * conservative default for steps that touch the outside world, and only the
 * author of the task may lower it.
 */
export declare const RETRY_POLICIES: readonly ["safe_retry", "verify_before_retry", "manual_only"];
export type RetryPolicy = (typeof RETRY_POLICIES)[number];
/** Coarse cause of a failure, surfaced to the agent and the UI. */
export declare const FAILURE_CATEGORIES: readonly ["agent_error", "tool_error", "timeout", "permission", "missing_input", "external_side_effect", "unknown"];
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];
/** What a schedule operation asked for, recorded before the host is touched. */
export declare const SCHEDULE_ACTIONS: readonly ["create", "update", "pause", "resume", "delete"];
export type ScheduleAction = (typeof SCHEDULE_ACTIONS)[number];
/**
 * Journal state of one schedule mutation.
 *
 * `pending` exists before the host call, so a crash in between is visible on
 * the next boot instead of silently half-applied. `reconciling` means the
 * startup pass could not settle it without guessing.
 */
export declare const SCHEDULE_OP_STATUSES: readonly ["pending", "processing", "succeeded", "failed", "reconciling", "failed_needs_user"];
export type ScheduleOpStatus = (typeof SCHEDULE_OP_STATUSES)[number];
export declare const idSchema: z.ZodString;
export declare const timestampSchema: z.ZodString;
export declare const stepErrorSchema: z.ZodObject<{
    code: z.ZodString;
    message: z.ZodString;
}, z.core.$strip>;
export type StepError = z.infer<typeof stepErrorSchema>;
export declare const stepDefinitionSchema: z.ZodObject<{
    stepId: z.ZodString;
    title: z.ZodString;
    instruction: z.ZodString;
    completionCriteria: z.ZodOptional<z.ZodString>;
    order: z.ZodNumber;
    required: z.ZodBoolean;
    retryPolicy: z.ZodOptional<z.ZodEnum<{
        safe_retry: "safe_retry";
        verify_before_retry: "verify_before_retry";
        manual_only: "manual_only";
    }>>;
}, z.core.$strip>;
export type StepDefinition = z.infer<typeof stepDefinitionSchema>;
export declare const DEFAULT_RETRY_POLICY: RetryPolicy;
export declare const scheduleRefSchema: z.ZodObject<{
    scheduleId: z.ZodString;
    timingKind: z.ZodString;
    timing: z.ZodRecord<z.ZodString, z.ZodUnknown>;
    state: z.ZodEnum<{
        active: "active";
        paused: "paused";
        unlinked: "unlinked";
    }>;
    title: z.ZodString;
    createdAt: z.ZodString;
    updatedAt: z.ZodString;
    lastError: z.ZodOptional<z.ZodString>;
    nextRunAt: z.ZodOptional<z.ZodString>;
    replayFloorAt: z.ZodOptional<z.ZodString>;
    acceptOccurrencesFrom: z.ZodOptional<z.ZodString>;
    timeZone: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export type ScheduleRef = z.infer<typeof scheduleRefSchema>;
export declare function invalidProtection(ref: ScheduleRef | undefined): boolean;
export declare const MAX_RETIRED_SCHEDULE_IDS = 500;
export declare const taskInputSpecSchema: z.ZodObject<{
    key: z.ZodString;
    label: z.ZodString;
    description: z.ZodOptional<z.ZodString>;
    defaultValue: z.ZodOptional<z.ZodString>;
    required: z.ZodBoolean;
}, z.core.$strip>;
export type TaskInputSpec = z.infer<typeof taskInputSpecSchema>;
export declare const runtimeInputsSchema: z.ZodRecord<z.ZodString, z.ZodString>;
export type RuntimeInputs = z.infer<typeof runtimeInputsSchema>;
export declare const taskRecordSchema: z.ZodObject<{
    taskId: z.ZodString;
    title: z.ZodString;
    description: z.ZodOptional<z.ZodString>;
    favorite: z.ZodOptional<z.ZodBoolean>;
    tags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    inputs: z.ZodOptional<z.ZodArray<z.ZodObject<{
        key: z.ZodString;
        label: z.ZodString;
        description: z.ZodOptional<z.ZodString>;
        defaultValue: z.ZodOptional<z.ZodString>;
        required: z.ZodBoolean;
    }, z.core.$strip>>>;
    boardCreation: z.ZodOptional<z.ZodObject<{
        requestId: z.ZodString;
        fingerprint: z.ZodString;
    }, z.core.$strip>>;
    status: z.ZodEnum<{
        active: "active";
        paused: "paused";
        archived: "archived";
    }>;
    revision: z.ZodNumber;
    ownerSessionId: z.ZodString;
    steps: z.ZodArray<z.ZodObject<{
        stepId: z.ZodString;
        title: z.ZodString;
        instruction: z.ZodString;
        completionCriteria: z.ZodOptional<z.ZodString>;
        order: z.ZodNumber;
        required: z.ZodBoolean;
        retryPolicy: z.ZodOptional<z.ZodEnum<{
            safe_retry: "safe_retry";
            verify_before_retry: "verify_before_retry";
            manual_only: "manual_only";
        }>>;
    }, z.core.$strip>>;
    scheduleRef: z.ZodOptional<z.ZodObject<{
        scheduleId: z.ZodString;
        timingKind: z.ZodString;
        timing: z.ZodRecord<z.ZodString, z.ZodUnknown>;
        state: z.ZodEnum<{
            active: "active";
            paused: "paused";
            unlinked: "unlinked";
        }>;
        title: z.ZodString;
        createdAt: z.ZodString;
        updatedAt: z.ZodString;
        lastError: z.ZodOptional<z.ZodString>;
        nextRunAt: z.ZodOptional<z.ZodString>;
        replayFloorAt: z.ZodOptional<z.ZodString>;
        acceptOccurrencesFrom: z.ZodOptional<z.ZodString>;
        timeZone: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>>;
    retiredScheduleIds: z.ZodOptional<z.ZodArray<z.ZodString>>;
    createdAt: z.ZodString;
    updatedAt: z.ZodString;
    schemaVersion: z.ZodNumber;
}, z.core.$strip>;
export type TaskRecord = z.infer<typeof taskRecordSchema>;
export declare const templateSnapshotSchema: z.ZodObject<{
    revision: z.ZodNumber;
    title: z.ZodString;
    steps: z.ZodArray<z.ZodObject<{
        stepId: z.ZodString;
        title: z.ZodString;
        instruction: z.ZodString;
        completionCriteria: z.ZodOptional<z.ZodString>;
        order: z.ZodNumber;
        required: z.ZodBoolean;
        retryPolicy: z.ZodOptional<z.ZodEnum<{
            safe_retry: "safe_retry";
            verify_before_retry: "verify_before_retry";
            manual_only: "manual_only";
        }>>;
    }, z.core.$strip>>;
}, z.core.$strip>;
export type TemplateSnapshot = z.infer<typeof templateSnapshotSchema>;
/** The user's confirmation that re-running a run may repeat external effects. */
export declare const recoveryConfirmationSchema: z.ZodObject<{
    sourceRunId: z.ZodString;
    failedStepIds: z.ZodArray<z.ZodString>;
    confirmedAt: z.ZodString;
    confirmationNote: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export type RecoveryConfirmation = z.infer<typeof recoveryConfirmationSchema>;
export declare const runArtifactSchema: z.ZodObject<{
    kind: z.ZodEnum<{
        https_url: "https_url";
        host_file: "host_file";
    }>;
    label: z.ZodString;
    ref: z.ZodString;
}, z.core.$strip>;
export declare const runArtifactsSchema: z.ZodArray<z.ZodObject<{
    kind: z.ZodEnum<{
        https_url: "https_url";
        host_file: "host_file";
    }>;
    label: z.ZodString;
    ref: z.ZodString;
}, z.core.$strip>>;
export type RunArtifact = z.infer<typeof runArtifactSchema>;
export declare const livenessDecisions: readonly ["executor_running", "unconfirmed", "executor_stopped"];
export type LivenessDecision = (typeof livenessDecisions)[number];
export declare const engineInstanceSchema: z.ZodObject<{
    instanceId: z.ZodString;
    startedAt: z.ZodString;
    stoppedAt: z.ZodOptional<z.ZodString>;
    shutdownType: z.ZodEnum<{
        unknown: "unknown";
        graceful: "graceful";
    }>;
}, z.core.$strip>;
export type EngineInstanceRecord = z.infer<typeof engineInstanceSchema>;
export declare const runRecordSchema: z.ZodObject<{
    runId: z.ZodString;
    taskId: z.ZodString;
    taskRevision: z.ZodNumber;
    taskOwnerSessionId: z.ZodString;
    sessionId: z.ZodString;
    status: z.ZodEnum<{
        succeeded: "succeeded";
        failed: "failed";
        blocked: "blocked";
        interrupted: "interrupted";
        queued: "queued";
        running: "running";
        skipped: "skipped";
    }>;
    triggerType: z.ZodEnum<{
        manual: "manual";
        schedule: "schedule";
    }>;
    scheduleId: z.ZodOptional<z.ZodString>;
    occurrenceKey: z.ZodOptional<z.ZodString>;
    idempotencyKey: z.ZodOptional<z.ZodString>;
    currentStepId: z.ZodOptional<z.ZodString>;
    progress: z.ZodNumber;
    requiredTotal: z.ZodNumber;
    requiredCompleted: z.ZodNumber;
    totalSteps: z.ZodNumber;
    startedAt: z.ZodString;
    claimedAt: z.ZodOptional<z.ZodString>;
    engineInstanceId: z.ZodOptional<z.ZodString>;
    executorIdentity: z.ZodOptional<z.ZodString>;
    livenessVersion: z.ZodOptional<z.ZodNumber>;
    manualAliveAt: z.ZodOptional<z.ZodString>;
    interruptionReason: z.ZodOptional<z.ZodEnum<{
        executor_terminated: "executor_terminated";
        claim_expired: "claim_expired";
        user_confirmed: "user_confirmed";
        agent_reported: "agent_reported";
    }>>;
    livenessEvidence: z.ZodOptional<z.ZodEnum<{
        user_confirmed: "user_confirmed";
        heartbeat: "heartbeat";
        host_confirmed: "host_confirmed";
        unverified: "unverified";
    }>>;
    interruptionDetectedAt: z.ZodOptional<z.ZodString>;
    pruneCutoff: z.ZodOptional<z.ZodString>;
    interruptionRepairPending: z.ZodOptional<z.ZodBoolean>;
    livenessReview: z.ZodOptional<z.ZodObject<{
        decision: z.ZodEnum<{
            executor_running: "executor_running";
            unconfirmed: "unconfirmed";
            executor_stopped: "executor_stopped";
        }>;
        requestId: z.ZodString;
        expectedGeneration: z.ZodNumber;
        previewVersion: z.ZodString;
        at: z.ZodString;
    }, z.core.$strip>>;
    boardRequestId: z.ZodOptional<z.ZodString>;
    updatedAt: z.ZodString;
    finishedAt: z.ZodOptional<z.ZodString>;
    summary: z.ZodOptional<z.ZodString>;
    error: z.ZodOptional<z.ZodObject<{
        code: z.ZodString;
        message: z.ZodString;
    }, z.core.$strip>>;
    artifacts: z.ZodOptional<z.ZodArray<z.ZodObject<{
        kind: z.ZodEnum<{
            https_url: "https_url";
            host_file: "host_file";
        }>;
        label: z.ZodString;
        ref: z.ZodString;
    }, z.core.$strip>>>;
    runtimeInputs: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>;
    attentionAcknowledged: z.ZodOptional<z.ZodObject<{
        reason: z.ZodEnum<{
            failed: "failed";
            interrupted: "interrupted";
        }>;
        acknowledgedAt: z.ZodString;
    }, z.core.$strip>>;
    resumesRunId: z.ZodOptional<z.ZodString>;
    recoveryCheckpoint: z.ZodOptional<z.ZodObject<{
        runId: z.ZodString;
        claimed: z.ZodBoolean;
    }, z.core.$strip>>;
    boardRecoveryPreview: z.ZodOptional<z.ZodString>;
    templateSnapshot: z.ZodObject<{
        revision: z.ZodNumber;
        title: z.ZodString;
        steps: z.ZodArray<z.ZodObject<{
            stepId: z.ZodString;
            title: z.ZodString;
            instruction: z.ZodString;
            completionCriteria: z.ZodOptional<z.ZodString>;
            order: z.ZodNumber;
            required: z.ZodBoolean;
            retryPolicy: z.ZodOptional<z.ZodEnum<{
                safe_retry: "safe_retry";
                verify_before_retry: "verify_before_retry";
                manual_only: "manual_only";
            }>>;
        }, z.core.$strip>>;
    }, z.core.$strip>;
    schemaVersion: z.ZodNumber;
    lastHeartbeatAt: z.ZodOptional<z.ZodString>;
    leaseExpiresAt: z.ZodOptional<z.ZodString>;
    executionToken: z.ZodOptional<z.ZodString>;
    requiresExecutionToken: z.ZodOptional<z.ZodBoolean>;
    executionGeneration: z.ZodOptional<z.ZodNumber>;
    staleDetectedAt: z.ZodOptional<z.ZodString>;
    failureCategory: z.ZodOptional<z.ZodEnum<{
        agent_error: "agent_error";
        tool_error: "tool_error";
        timeout: "timeout";
        permission: "permission";
        missing_input: "missing_input";
        external_side_effect: "external_side_effect";
        unknown: "unknown";
    }>>;
    needsUserConfirmation: z.ZodOptional<z.ZodBoolean>;
    recoveryConfirmation: z.ZodOptional<z.ZodObject<{
        sourceRunId: z.ZodString;
        failedStepIds: z.ZodArray<z.ZodString>;
        confirmedAt: z.ZodString;
        confirmationNote: z.ZodOptional<z.ZodString>;
    }, z.core.$strip>>;
}, z.core.$strip>;
export type RunRecord = z.infer<typeof runRecordSchema>;
export declare const runStepRecordSchema: z.ZodObject<{
    runId: z.ZodString;
    stepId: z.ZodString;
    taskId: z.ZodString;
    order: z.ZodNumber;
    title: z.ZodString;
    required: z.ZodBoolean;
    status: z.ZodEnum<{
        failed: "failed";
        running: "running";
        skipped: "skipped";
        pending: "pending";
        completed: "completed";
    }>;
    attempt: z.ZodNumber;
    startedAt: z.ZodOptional<z.ZodString>;
    finishedAt: z.ZodOptional<z.ZodString>;
    summary: z.ZodOptional<z.ZodString>;
    error: z.ZodOptional<z.ZodObject<{
        code: z.ZodString;
        message: z.ZodString;
    }, z.core.$strip>>;
    carryOverFromRunId: z.ZodOptional<z.ZodString>;
    updatedAt: z.ZodString;
    failureCategory: z.ZodOptional<z.ZodEnum<{
        agent_error: "agent_error";
        tool_error: "tool_error";
        timeout: "timeout";
        permission: "permission";
        missing_input: "missing_input";
        external_side_effect: "external_side_effect";
        unknown: "unknown";
    }>>;
    retryPolicy: z.ZodOptional<z.ZodEnum<{
        safe_retry: "safe_retry";
        verify_before_retry: "verify_before_retry";
        manual_only: "manual_only";
    }>>;
    lastHeartbeatAt: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export type RunStepRecord = z.infer<typeof runStepRecordSchema>;
/**
 * Idempotency reservation.
 *
 * Written before the run row so two concurrent triggers with the same key
 * cannot both create a run, and removed when the creation fails so a retry is
 * possible. `state: 'committed'` means the run exists.
 */
export declare const idempotencyRecordSchema: z.ZodObject<{
    taskId: z.ZodString;
    idempotencyKey: z.ZodString;
    ownerSessionId: z.ZodString;
    state: z.ZodEnum<{
        reserved: "reserved";
        committed: "committed";
    }>;
    runId: z.ZodOptional<z.ZodString>;
    createdAt: z.ZodString;
    updatedAt: z.ZodString;
}, z.core.$strip>;
export type IdempotencyRecord = z.infer<typeof idempotencyRecordSchema>;
/**
 * Concurrency accounting: one row per non-terminal run.
 *
 * Counting the index is O(active runs); scanning every run to count them is
 * not, and the PRD's 50k-run dataset makes the difference observable. The
 * index is rebuilt from persisted runs on boot, so a crash cannot leak a slot.
 */
export declare const activeRunRecordSchema: z.ZodObject<{
    runId: z.ZodString;
    taskId: z.ZodString;
    ownerSessionId: z.ZodString;
    sessionId: z.ZodString;
    startedAt: z.ZodString;
    leaseExpiresAt: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export type ActiveRunRecord = z.infer<typeof activeRunRecordSchema>;
/**
 * Per-task index used for in-memory keyset pagination.
 *
 * The host KV exposes iteration. The task prefix filters unrelated runs,
 * and the run ID breaks ties when runs share a millisecond.
 */
export declare const runIndexRecordSchema: z.ZodObject<{
    runId: z.ZodString;
    taskId: z.ZodString;
    ownerSessionId: z.ZodString;
    status: z.ZodEnum<{
        succeeded: "succeeded";
        failed: "failed";
        blocked: "blocked";
        interrupted: "interrupted";
        queued: "queued";
        running: "running";
        skipped: "skipped";
    }>;
    startedAt: z.ZodString;
}, z.core.$strip>;
export type RunIndexRecord = z.infer<typeof runIndexRecordSchema>;
/** One journal row per schedule mutation, so a half-applied change is visible. */
export declare const scheduleOpRecordSchema: z.ZodObject<{
    operationId: z.ZodString;
    taskId: z.ZodString;
    ownerSessionId: z.ZodString;
    scheduleId: z.ZodOptional<z.ZodString>;
    action: z.ZodEnum<{
        create: "create";
        update: "update";
        pause: "pause";
        resume: "resume";
        delete: "delete";
    }>;
    status: z.ZodEnum<{
        succeeded: "succeeded";
        failed: "failed";
        pending: "pending";
        processing: "processing";
        reconciling: "reconciling";
        failed_needs_user: "failed_needs_user";
    }>;
    taskRevision: z.ZodOptional<z.ZodNumber>;
    taskStatus: z.ZodOptional<z.ZodEnum<{
        active: "active";
        paused: "paused";
        archived: "archived";
    }>>;
    timing: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
    createdAt: z.ZodString;
    updatedAt: z.ZodString;
    lastError: z.ZodOptional<z.ZodString>;
    reconcileAttempts: z.ZodOptional<z.ZodNumber>;
    reconciledAt: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export type ScheduleOpRecord = z.infer<typeof scheduleOpRecordSchema>;
export declare const globalStateSchema: z.ZodObject<{
    schemaVersion: z.ZodNumber;
    appliedMigrations: z.ZodRecord<z.ZodString, z.ZodString>;
    lastRecoveryScanAt: z.ZodOptional<z.ZodString>;
    lastPruneAt: z.ZodOptional<z.ZodString>;
    lastScheduleReconcileAt: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export type GlobalState = z.infer<typeof globalStateSchema>;
export declare const scheduleTestSchema: z.ZodObject<{
    testId: z.ZodString;
    taskId: z.ZodString;
    ownerSessionId: z.ZodString;
    scheduleId: z.ZodString;
    requestId: z.ZodString;
    requestedAt: z.ZodString;
    requestStatus: z.ZodEnum<{
        pending: "pending";
        requesting: "requesting";
        accepted: "accepted";
        rejected: "rejected";
        uncertain: "uncertain";
    }>;
    dismissedAt: z.ZodOptional<z.ZodString>;
    reusesTestId: z.ZodOptional<z.ZodString>;
    occurrenceKey: z.ZodOptional<z.ZodString>;
    deliveredAt: z.ZodOptional<z.ZodString>;
    errorCode: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export type ScheduleTest = z.infer<typeof scheduleTestSchema>;
export declare const boardRunRequestSchema: z.ZodObject<{
    ownerSessionId: z.ZodString;
    requestId: z.ZodString;
    taskId: z.ZodString;
    expectedRevision: z.ZodNumber;
    runId: z.ZodOptional<z.ZodString>;
    runtimeInputs: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>;
    dispatchStatus: z.ZodEnum<{
        pending: "pending";
        unknown: "unknown";
        accepted: "accepted";
        rejected: "rejected";
        sending: "sending";
        unavailable: "unavailable";
    }>;
    dispatchAttempts: z.ZodArray<z.ZodString>;
    hostMessageId: z.ZodOptional<z.ZodString>;
    createdAt: z.ZodString;
    updatedAt: z.ZodString;
}, z.core.$strip>;
export type BoardRunRequest = z.infer<typeof boardRunRequestSchema>;
export declare const TABLES: {
    readonly tasks: "tasks";
    readonly runs: "task_runs";
    readonly steps: "task_run_steps";
    readonly idempotency: "idempotency";
    readonly activeRuns: "active_runs";
    readonly runIndex: "run_index";
    readonly scheduleOps: "schedule_ops";
    readonly scheduleTests: "schedule_tests";
    readonly boardRuns: "board_run_requests";
    readonly engineInstances: "engine_instances";
    readonly meta: "meta";
};
/** `${runId}/${stepId}` — the composite key of the step table. */
export declare function stepKey(runId: string, stepId: string): string;
/** `${taskId}/${startedAt}/${runId}` — sortable per-task run index key. */
export declare function runIndexKey(taskId: string, startedAt: string, runId: string): string;
/** `${taskId}/${idempotencyKey}` — one reservation per key per task. */
export declare function idempotencyKeyOf(taskId: string, idempotencyKey: string): string;
/** Keep the newest retired schedule IDs bounded on the task record. */
export declare function appendRetiredScheduleId(existing: readonly string[] | undefined, scheduleId: string): string[];
