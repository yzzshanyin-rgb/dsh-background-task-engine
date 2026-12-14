/**
 * TaskEngine: composition root for the plugin (PRD 8.2, 8.4, FR-012, 1.2.0 §5).
 *
 * Startup sequence (all failures are explicit, never silent):
 *   1. open the StorageDomain declared in src/storage/spec.ts
 *   2. run idempotent migrations from the persisted ledger
 *   3. verify record integrity (runs reference tasks, steps belong to runs)
 *   4. reconcile schedule journals a previous process left open
 *   5. record this instance and scan activity. Interruption requires verified
 *      executor termination, including during startup
 *   6. prune terminal runs older than `historyRetentionDays`
 *
 * If step 1 fails the `ready` promise rejects and every tool returns
 * TASK_STORAGE_ERROR — the plugin does not fall back to in-memory storage
 * (PRD 16.3).
 */
import type { ExecutorLivenessAdapter } from './liveness.js';
import { type HostContextLike } from '../host.js';
import { TaskEngineError } from '../errors.js';
import type { EngineConfig } from '../config.js';
import { Repository } from '../storage/repository.js';
import { type IntegrityReport } from '../storage/spec.js';
import { ScheduleAdapter } from './schedule-adapter.js';
import { TaskService } from './task-service.js';
import { RunService } from './run-service.js';
import { ExecutionDispatchService, type ExecutionDispatchAdapter } from './execution-dispatch.js';
export type IntegrityStatus = 'ok' | 'issues' | 'unknown';
export interface EngineDiagnostics {
    storageAvailable: boolean;
    scheduleAvailable: boolean;
    activeRunCount: number;
    blockedRunCount: number;
    interruptedRunCount: number;
    schemaVersion: number;
    taskCount: number;
    runCount: number;
    lastRecoveryScanAt?: string;
    lastPruneAt?: string;
    lastScheduleReconcileAt?: string;
    staleRunsInterrupted: number;
    staleRunsSuspected: number;
    unsettledScheduleOps: number;
    needsUserScheduleOps: number;
    integrityStatus: IntegrityStatus;
    integrity: IntegrityReport | null;
    migrations: {
        applied: string[];
        skipped: string[];
    } | null;
    lastError?: string;
}
export declare class TaskEngine {
    private readonly ctx;
    private readonly now;
    private readonly executionAdapter?;
    readonly livenessAdapter?: ExecutorLivenessAdapter | undefined;
    readonly instanceId: `${string}-${string}-${string}-${string}-${string}`;
    private readonly startedAt;
    private instanceRecorded;
    readonly config: EngineConfig;
    readonly ready: Promise<void>;
    private domain?;
    private repo?;
    private audit?;
    private schedules?;
    private ledger?;
    private tasks?;
    private runs?;
    private execution?;
    private initError?;
    private boardFence;
    private disposed;
    private readonly diagnostics;
    constructor(ctx: HostContextLike, config: EngineConfig, now?: () => string, executionAdapter?: ExecutionDispatchAdapter | undefined, livenessAdapter?: ExecutorLivenessAdapter | undefined);
    private init;
    /** Wait for startup to finish; throws a TaskEngineError when storage is unavailable. */
    waitReady(): Promise<void>;
    get taskService(): TaskService;
    get runService(): RunService;
    /** TaskService may be used for schedule-only operations; storage must be ready. */
    get scheduleAdapter(): ScheduleAdapter;
    get executionDispatch(): ExecutionDispatchService;
    get repository(): Repository;
    /** True when board routes are protected by the same-origin fence. */
    get boardFenceActive(): boolean;
    /** Set by the plugin entry once the routes are registered behind the fence. */
    markBoardFenceActive(): void;
    get startupError(): TaskEngineError | undefined;
    /**
     * Diagnostics for one caller.
     *
     * Every number is read from the persisted tables at call time — never from a
     * cached snapshot — so a report can be trusted as "what the store says now".
     */
    diagnosticsFor(sessionId: string): Promise<EngineDiagnostics>;
    executionCapabilities(): {
        executorLivenessAvailable: boolean;
        livenessVerification: string;
        autoDispatchAvailable: boolean;
        composerAvailable: boolean;
        reason: string | undefined;
    } | {
        executorLivenessAvailable: boolean;
        livenessVerification: string;
        autoDispatchAvailable: false;
        composerAvailable: false;
    };
    integrityForSession(sessionId: string): IntegrityReport | null;
    /** Re-verify integrity on demand (used by the status tool and the UI). */
    recheckIntegrity(sessionId?: string): IntegrityReport | null;
    private scopeIntegrity;
    /** Recompute the cached counters without touching persistence. */
    refreshCounters(): void;
    /** Release the domain handle. User data is never deleted. */
    dispose(): Promise<void>;
}
/** Domain record schemas, re-exported for diagnostics and tests. */
export declare const domainSchemas: {
    tasks: import("zod").ZodObject<{
        taskId: import("zod").ZodString;
        title: import("zod").ZodString;
        description: import("zod").ZodOptional<import("zod").ZodString>;
        favorite: import("zod").ZodOptional<import("zod").ZodBoolean>;
        tags: import("zod").ZodOptional<import("zod").ZodArray<import("zod").ZodString>>;
        boardCreation: import("zod").ZodOptional<import("zod").ZodObject<{
            requestId: import("zod").ZodString;
            fingerprint: import("zod").ZodString;
        }, import("zod/v4/core").$strip>>;
        status: import("zod").ZodEnum<{
            active: "active";
            paused: "paused";
            archived: "archived";
        }>;
        revision: import("zod").ZodNumber;
        ownerSessionId: import("zod").ZodString;
        steps: import("zod").ZodArray<import("zod").ZodObject<{
            stepId: import("zod").ZodString;
            title: import("zod").ZodString;
            instruction: import("zod").ZodString;
            completionCriteria: import("zod").ZodOptional<import("zod").ZodString>;
            order: import("zod").ZodNumber;
            required: import("zod").ZodBoolean;
            retryPolicy: import("zod").ZodOptional<import("zod").ZodEnum<{
                safe_retry: "safe_retry";
                verify_before_retry: "verify_before_retry";
                manual_only: "manual_only";
            }>>;
        }, import("zod/v4/core").$strip>>;
        scheduleRef: import("zod").ZodOptional<import("zod").ZodObject<{
            scheduleId: import("zod").ZodString;
            timingKind: import("zod").ZodString;
            timing: import("zod").ZodRecord<import("zod").ZodString, import("zod").ZodUnknown>;
            state: import("zod").ZodEnum<{
                active: "active";
                paused: "paused";
                unlinked: "unlinked";
            }>;
            title: import("zod").ZodString;
            createdAt: import("zod").ZodString;
            updatedAt: import("zod").ZodString;
            lastError: import("zod").ZodOptional<import("zod").ZodString>;
            nextRunAt: import("zod").ZodOptional<import("zod").ZodString>;
            acceptOccurrencesFrom: import("zod").ZodOptional<import("zod").ZodString>;
            timeZone: import("zod").ZodOptional<import("zod").ZodString>;
        }, import("zod/v4/core").$strip>>;
        retiredScheduleIds: import("zod").ZodOptional<import("zod").ZodArray<import("zod").ZodString>>;
        createdAt: import("zod").ZodString;
        updatedAt: import("zod").ZodString;
        schemaVersion: import("zod").ZodNumber;
    }, import("zod/v4/core").$strip>;
    runs: import("zod").ZodObject<{
        runId: import("zod").ZodString;
        taskId: import("zod").ZodString;
        taskRevision: import("zod").ZodNumber;
        taskOwnerSessionId: import("zod").ZodString;
        sessionId: import("zod").ZodString;
        status: import("zod").ZodEnum<{
            queued: "queued";
            running: "running";
            blocked: "blocked";
            succeeded: "succeeded";
            failed: "failed";
            interrupted: "interrupted";
            skipped: "skipped";
        }>;
        triggerType: import("zod").ZodEnum<{
            manual: "manual";
            schedule: "schedule";
        }>;
        scheduleId: import("zod").ZodOptional<import("zod").ZodString>;
        occurrenceKey: import("zod").ZodOptional<import("zod").ZodString>;
        idempotencyKey: import("zod").ZodOptional<import("zod").ZodString>;
        currentStepId: import("zod").ZodOptional<import("zod").ZodString>;
        progress: import("zod").ZodNumber;
        requiredTotal: import("zod").ZodNumber;
        requiredCompleted: import("zod").ZodNumber;
        totalSteps: import("zod").ZodNumber;
        startedAt: import("zod").ZodString;
        claimedAt: import("zod").ZodOptional<import("zod").ZodString>;
        engineInstanceId: import("zod").ZodOptional<import("zod").ZodString>;
        executorIdentity: import("zod").ZodOptional<import("zod").ZodString>;
        livenessVersion: import("zod").ZodOptional<import("zod").ZodNumber>;
        manualAliveAt: import("zod").ZodOptional<import("zod").ZodString>;
        interruptionReason: import("zod").ZodOptional<import("zod").ZodEnum<{
            executor_terminated: "executor_terminated";
            claim_expired: "claim_expired";
            user_confirmed: "user_confirmed";
            agent_reported: "agent_reported";
        }>>;
        livenessEvidence: import("zod").ZodOptional<import("zod").ZodEnum<{
            user_confirmed: "user_confirmed";
            heartbeat: "heartbeat";
            host_confirmed: "host_confirmed";
            unverified: "unverified";
        }>>;
        interruptionDetectedAt: import("zod").ZodOptional<import("zod").ZodString>;
        interruptionRepairPending: import("zod").ZodOptional<import("zod").ZodBoolean>;
        livenessReview: import("zod").ZodOptional<import("zod").ZodObject<{
            decision: import("zod").ZodEnum<{
                executor_running: "executor_running";
                unconfirmed: "unconfirmed";
                executor_stopped: "executor_stopped";
            }>;
            requestId: import("zod").ZodString;
            expectedGeneration: import("zod").ZodNumber;
            previewVersion: import("zod").ZodString;
            at: import("zod").ZodString;
        }, import("zod/v4/core").$strip>>;
        boardRequestId: import("zod").ZodOptional<import("zod").ZodString>;
        updatedAt: import("zod").ZodString;
        finishedAt: import("zod").ZodOptional<import("zod").ZodString>;
        summary: import("zod").ZodOptional<import("zod").ZodString>;
        error: import("zod").ZodOptional<import("zod").ZodObject<{
            code: import("zod").ZodString;
            message: import("zod").ZodString;
        }, import("zod/v4/core").$strip>>;
        artifacts: import("zod").ZodOptional<import("zod").ZodArray<import("zod").ZodObject<{
            kind: import("zod").ZodEnum<{
                https_url: "https_url";
                host_file: "host_file";
            }>;
            label: import("zod").ZodString;
            ref: import("zod").ZodString;
        }, import("zod/v4/core").$strip>>>;
        attentionAcknowledged: import("zod").ZodOptional<import("zod").ZodObject<{
            reason: import("zod").ZodEnum<{
                failed: "failed";
                interrupted: "interrupted";
            }>;
            acknowledgedAt: import("zod").ZodString;
        }, import("zod/v4/core").$strip>>;
        resumesRunId: import("zod").ZodOptional<import("zod").ZodString>;
        recoveryCheckpoint: import("zod").ZodOptional<import("zod").ZodObject<{
            runId: import("zod").ZodString;
            claimed: import("zod").ZodBoolean;
        }, import("zod/v4/core").$strip>>;
        boardRecoveryPreview: import("zod").ZodOptional<import("zod").ZodString>;
        templateSnapshot: import("zod").ZodObject<{
            revision: import("zod").ZodNumber;
            title: import("zod").ZodString;
            steps: import("zod").ZodArray<import("zod").ZodObject<{
                stepId: import("zod").ZodString;
                title: import("zod").ZodString;
                instruction: import("zod").ZodString;
                completionCriteria: import("zod").ZodOptional<import("zod").ZodString>;
                order: import("zod").ZodNumber;
                required: import("zod").ZodBoolean;
                retryPolicy: import("zod").ZodOptional<import("zod").ZodEnum<{
                    safe_retry: "safe_retry";
                    verify_before_retry: "verify_before_retry";
                    manual_only: "manual_only";
                }>>;
            }, import("zod/v4/core").$strip>>;
        }, import("zod/v4/core").$strip>;
        schemaVersion: import("zod").ZodNumber;
        lastHeartbeatAt: import("zod").ZodOptional<import("zod").ZodString>;
        leaseExpiresAt: import("zod").ZodOptional<import("zod").ZodString>;
        executionToken: import("zod").ZodOptional<import("zod").ZodString>;
        requiresExecutionToken: import("zod").ZodOptional<import("zod").ZodBoolean>;
        executionGeneration: import("zod").ZodOptional<import("zod").ZodNumber>;
        staleDetectedAt: import("zod").ZodOptional<import("zod").ZodString>;
        failureCategory: import("zod").ZodOptional<import("zod").ZodEnum<{
            unknown: "unknown";
            agent_error: "agent_error";
            tool_error: "tool_error";
            timeout: "timeout";
            permission: "permission";
            missing_input: "missing_input";
            external_side_effect: "external_side_effect";
        }>>;
        needsUserConfirmation: import("zod").ZodOptional<import("zod").ZodBoolean>;
        recoveryConfirmation: import("zod").ZodOptional<import("zod").ZodObject<{
            sourceRunId: import("zod").ZodString;
            failedStepIds: import("zod").ZodArray<import("zod").ZodString>;
            confirmedAt: import("zod").ZodString;
            confirmationNote: import("zod").ZodOptional<import("zod").ZodString>;
        }, import("zod/v4/core").$strip>>;
    }, import("zod/v4/core").$strip>;
    steps: import("zod").ZodObject<{
        runId: import("zod").ZodString;
        stepId: import("zod").ZodString;
        taskId: import("zod").ZodString;
        order: import("zod").ZodNumber;
        title: import("zod").ZodString;
        required: import("zod").ZodBoolean;
        status: import("zod").ZodEnum<{
            running: "running";
            failed: "failed";
            skipped: "skipped";
            pending: "pending";
            completed: "completed";
        }>;
        attempt: import("zod").ZodNumber;
        startedAt: import("zod").ZodOptional<import("zod").ZodString>;
        finishedAt: import("zod").ZodOptional<import("zod").ZodString>;
        summary: import("zod").ZodOptional<import("zod").ZodString>;
        error: import("zod").ZodOptional<import("zod").ZodObject<{
            code: import("zod").ZodString;
            message: import("zod").ZodString;
        }, import("zod/v4/core").$strip>>;
        carryOverFromRunId: import("zod").ZodOptional<import("zod").ZodString>;
        updatedAt: import("zod").ZodString;
        failureCategory: import("zod").ZodOptional<import("zod").ZodEnum<{
            unknown: "unknown";
            agent_error: "agent_error";
            tool_error: "tool_error";
            timeout: "timeout";
            permission: "permission";
            missing_input: "missing_input";
            external_side_effect: "external_side_effect";
        }>>;
        retryPolicy: import("zod").ZodOptional<import("zod").ZodEnum<{
            safe_retry: "safe_retry";
            verify_before_retry: "verify_before_retry";
            manual_only: "manual_only";
        }>>;
        lastHeartbeatAt: import("zod").ZodOptional<import("zod").ZodString>;
    }, import("zod/v4/core").$strip>;
    meta: import("zod").ZodObject<{
        schemaVersion: import("zod").ZodNumber;
        appliedMigrations: import("zod").ZodRecord<import("zod").ZodString, import("zod").ZodString>;
        lastRecoveryScanAt: import("zod").ZodOptional<import("zod").ZodString>;
        lastPruneAt: import("zod").ZodOptional<import("zod").ZodString>;
        lastScheduleReconcileAt: import("zod").ZodOptional<import("zod").ZodString>;
    }, import("zod/v4/core").$strip>;
};
