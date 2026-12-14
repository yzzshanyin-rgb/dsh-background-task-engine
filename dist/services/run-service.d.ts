/**
 * Run lifecycle: creation, heartbeats, step reports, finishing, recovery.
 *
 * Two rules shape this file.
 *
 * 1. A run is created inside one serialized critical section: the idempotency
 *    lookup, the concurrency count, the reservation and the insert are one
 *    sequence, and the reservation survives a crash. A bare "check then write"
 *    is exactly the race the PRD calls out.
 * 2. A run's cached progress is never the source of truth. Every mutation
 *    recomputes it from the step rows, and a read that finds drift repairs it,
 *    so a step write that outlived a failed summary write heals on the next
 *    touch instead of leaving a run that can never finish.
 */
import type { LivenessDecision, RunRecord, RunStepRecord, StepError, FailureCategory, RunArtifact } from '../domain/records.js';
import { runIndexKey } from '../domain/records.js';
import { orderedSteps, runTransitionProblem } from '../domain/state.js';
import { KeyedMutex } from '../utils/mutex.js';
import type { EngineConfig } from '../config.js';
import type { AuditTrail } from './audit.js';
import type { ExecutorLivenessAdapter } from './liveness.js';
import type { Repository } from '../storage/repository.js';
export declare const HISTORY_DEFAULT_LIMIT = 20;
export declare const HISTORY_MAX_LIMIT = 50;
export interface StartRunInput {
    sessionId: string;
    taskId?: string;
    triggerPayload?: string;
    triggerType?: 'manual' | 'schedule';
    scheduleId?: string;
    occurrenceKey?: string;
    idempotencyKey?: string;
    manualRunId?: string;
    defer?: boolean;
    board?: {
        requestId: string;
        expectedRevision: number;
    };
    source?: string;
}
export interface StartRunResult {
    run: RunRecord;
    steps: RunStepRecord[];
    deduplicated: boolean;
}
export interface StepReportInput {
    sessionId: string;
    runId: string;
    stepId: string;
    action: 'started' | 'completed' | 'failed' | 'skipped';
    summary?: string;
    error?: StepError;
    failureCategory?: FailureCategory;
    executionToken?: string;
    source?: string;
}
export interface FinishInput {
    sessionId: string;
    runId: string;
    status: 'succeeded' | 'failed' | 'blocked' | 'interrupted' | 'skipped';
    summary?: string;
    artifacts?: RunArtifact[];
    error?: StepError;
    failureCategory?: FailureCategory;
    executionToken?: string;
    source?: string;
}
export interface ResumeInput {
    sessionId: string;
    runId: string;
    confirmation?: string;
    note?: string;
    board?: {
        taskId: string;
        previewVersion: string;
        requestId: string;
    };
}
export interface HistoryInput {
    sessionId: string;
    taskId: string;
    status?: string;
    limit?: number;
    cursor?: string;
}
export interface HistoryRow {
    runId: string;
    taskId: string;
    status: string;
    triggerType: string;
    taskRevision: number;
    startedAt: string;
    finishedAt?: string;
    progress: number;
    requiredCompleted: number;
    requiredTotal: number;
    summary?: string;
    error?: StepError;
    failureCategory?: FailureCategory;
    resumesRunId?: string;
    needsUserConfirmation?: boolean;
    steps: Array<{
        stepId: string;
        order: number;
        title: string;
        status: string;
        required: boolean;
    }>;
}
export interface HistoryResult {
    rows: HistoryRow[];
    nextCursor?: string;
    total: number;
}
export declare class RunService {
    private readonly repo;
    private readonly config;
    private readonly audit;
    private readonly now;
    private readonly ownerLock;
    private readonly engineInstanceId?;
    private readonly executorLiveness?;
    private readonly lock;
    private readonly scanCursors;
    private readonly lastScans;
    private readonly conflictedKeys;
    constructor(repo: Repository, config: EngineConfig, audit: AuditTrail, now: () => Date, ownerLock?: KeyedMutex, engineInstanceId?: string | undefined, executorLiveness?: ExecutorLivenessAdapter | undefined);
    /**
     * Create (or find) the run for one trigger.
     *
     * The same key always yields the same run: for schedules the key is the
     * schedule id plus its occurrence, for manual calls it is the caller's
     * manualRunId. Repeated delivery of one occurrence therefore returns the
     * existing run as `deduplicated` instead of starting a second execution.
     */
    start(input: StartRunInput): Promise<StartRunResult>;
    begin(input: {
        sessionId: string;
        runId: string;
        taskId?: string;
        executionToken?: string;
        source?: string;
    }): Promise<{
        run: RunRecord;
        steps: RunStepRecord[];
        deduplicated: boolean;
    }>;
    /**
     * Accept one heartbeat and renew the lease.
     *
     * A heartbeat is evidence about the executor, not about the work: it never
     * changes a step's result and never decides that an external effect did not
     * happen.
     */
    heartbeat(input: {
        sessionId: string;
        runId: string;
        executionToken?: string;
        note?: string;
    }): Promise<{
        run: RunRecord;
        leaseExpiresAt?: string;
        accepted: boolean;
        warning?: string;
    }>;
    reportStep(input: StepReportInput): Promise<{
        run: RunRecord;
        step: RunStepRecord;
        steps: RunStepRecord[];
    }>;
    finish(input: FinishInput): Promise<{
        run: RunRecord;
        steps: RunStepRecord[];
    }>;
    private recoverySource;
    /** Older executed rows need not have claimedAt or a heartbeat. Only a known
     * unclaimed cancellation/expiry releases a recovery intent for another try. */
    private claimedRecovery;
    attentionPage(sessionId: string, limit: number, cursor?: string, runs?: {
        runId: string;
        taskId: string;
        taskRevision: number;
        taskOwnerSessionId: string;
        sessionId: string;
        status: "queued" | "running" | "blocked" | "succeeded" | "failed" | "interrupted" | "skipped";
        triggerType: "manual" | "schedule";
        progress: number;
        requiredTotal: number;
        requiredCompleted: number;
        totalSteps: number;
        startedAt: string;
        updatedAt: string;
        templateSnapshot: {
            revision: number;
            title: string;
            steps: {
                stepId: string;
                title: string;
                instruction: string;
                order: number;
                required: boolean;
                completionCriteria?: string | undefined;
                retryPolicy?: "safe_retry" | "verify_before_retry" | "manual_only" | undefined;
            }[];
        };
        schemaVersion: number;
        scheduleId?: string | undefined;
        occurrenceKey?: string | undefined;
        idempotencyKey?: string | undefined;
        currentStepId?: string | undefined;
        claimedAt?: string | undefined;
        engineInstanceId?: string | undefined;
        executorIdentity?: string | undefined;
        livenessVersion?: number | undefined;
        manualAliveAt?: string | undefined;
        interruptionReason?: "executor_terminated" | "claim_expired" | "user_confirmed" | "agent_reported" | undefined;
        livenessEvidence?: "user_confirmed" | "heartbeat" | "host_confirmed" | "unverified" | undefined;
        interruptionDetectedAt?: string | undefined;
        interruptionRepairPending?: boolean | undefined;
        livenessReview?: {
            decision: "executor_running" | "unconfirmed" | "executor_stopped";
            requestId: string;
            expectedGeneration: number;
            previewVersion: string;
            at: string;
        } | undefined;
        boardRequestId?: string | undefined;
        finishedAt?: string | undefined;
        summary?: string | undefined;
        error?: {
            code: string;
            message: string;
        } | undefined;
        artifacts?: {
            kind: "https_url" | "host_file";
            label: string;
            ref: string;
        }[] | undefined;
        attentionAcknowledged?: {
            reason: "failed" | "interrupted";
            acknowledgedAt: string;
        } | undefined;
        resumesRunId?: string | undefined;
        recoveryCheckpoint?: {
            runId: string;
            claimed: boolean;
        } | undefined;
        boardRecoveryPreview?: string | undefined;
        lastHeartbeatAt?: string | undefined;
        leaseExpiresAt?: string | undefined;
        executionToken?: string | undefined;
        requiresExecutionToken?: boolean | undefined;
        executionGeneration?: number | undefined;
        staleDetectedAt?: string | undefined;
        failureCategory?: "unknown" | "agent_error" | "tool_error" | "timeout" | "permission" | "missing_input" | "external_side_effect" | undefined;
        needsUserConfirmation?: boolean | undefined;
        recoveryConfirmation?: {
            sourceRunId: string;
            failedStepIds: string[];
            confirmedAt: string;
            confirmationNote?: string | undefined;
        } | undefined;
    }[]): {
        items: {
            runId: string;
            taskId: string;
            title: string;
            reason: "blocked" | "failed" | "interrupted" | "timeout" | "suspected_stale" | "confirmation";
            status: "queued" | "running" | "blocked" | "succeeded" | "failed" | "interrupted" | "skipped";
            enteredAt: string;
            detail: string | null;
            recoveryRunId: string | null;
            primaryAction: string;
            canAcknowledge: boolean;
        }[];
        total: number;
        nextCursor: string | null;
        hasActiveRuns: boolean;
    };
    acknowledgeAttention(sessionId: string, taskId: string, runId: string, reason: string): Promise<{
        runId: string;
        acknowledged: boolean;
    }>;
    private attentionReason;
    recoveryPreview(sessionId: string, runId: string): {
        canResume: boolean;
        reason: string | null;
        recoveryRunId: string | null;
        taskRevision: number;
        sourceRunId: string;
        needsConfirmation: boolean;
        carriedSteps: {
            stepId: string;
            title: string;
            order: number;
            status: "running" | "failed" | "skipped" | "pending" | "completed";
        }[];
        pendingSteps: {
            stepId: string;
            title: string;
            order: number;
            status: "running" | "failed" | "skipped" | "pending" | "completed";
        }[];
        riskyStepIds: string[];
        previewVersion: string;
    } | undefined;
    private planRecovery;
    /** Keep the source intact and create a new execution from its snapshot. */
    resume(input: ResumeInput): Promise<StartRunResult>;
    /** Repair derived rows once storage is open and before callers can start runs. */
    recoverCreations(): Promise<void>;
    private repairRunIndexes;
    private recoverIdempotency;
    cancelQueued(sessionId: string, taskId: string, runId: string): Promise<RunRecord>;
    isLiveRun(run: RunRecord, now?: Date): boolean;
    isQueueExpired(run: RunRecord | undefined, now: Date): boolean;
    expireQueuedRuns(sessionId?: string): Promise<number>;
    private claimIdentity;
    private observation;
    livenessPreview(run: RunRecord): {
        expectedGeneration: number;
        previewVersion: string;
    } | undefined;
    verifyLiveness(input: {
        sessionId: string;
        taskId: string;
        runId: string;
        decision: LivenessDecision;
        expectedGeneration: number;
        previewVersion: string;
        requestId: string;
        confirmed: boolean;
    }): Promise<{
        runId: string;
        status: "queued" | "running" | "blocked" | "succeeded" | "failed" | "interrupted" | "skipped";
        requiresRecoveryReview: boolean;
    }>;
    private interrupt;
    private completeInterruption;
    repairInterruptions(sessionId?: string): Promise<void>;
    private opportunisticScan;
    /** Reads health from authoritative rows under the same lock as heartbeat and step writes. */
    scanStale(options: {
        startup: boolean;
        sessionId?: string;
        opportunistic?: boolean;
    }): Promise<{
        scanned: number;
        suspected: number;
        interrupted: number;
        scannedAt: string;
    }>;
    /**
     * History page.
     *
     * Keyset pagination on (startedAt, runId): a cursor names the last row shown,
     * so a page never repeats or skips rows that share a timestamp, and the
     * index is filtered by task before selecting the requested window.
     */
    history(input: HistoryInput): HistoryResult;
    /** Repair a run whose cached summary drifted from its steps. */
    reconcileRun(runId: string): Promise<{
        run: RunRecord;
        repaired: boolean;
    }>;
    stepsOf(runId: string): Promise<RunStepRecord[]>;
    countActiveRuns(ownerSessionId: string): number;
    countBlockedRuns(ownerSessionId: string): number;
    countInterruptedRuns(ownerSessionId: string): number;
    healthOf(run: RunRecord, now?: Date): import("../domain/state.js").RunHealthResult;
    /**
     * Delete expired terminal runs in bounded batches.
     *
     * Never touches a run that still occupies a slot, and never touches steps of
     * a run it is not deleting, so an interrupted prune costs at most one run.
     */
    prune(batchSize?: number): Promise<{
        runsDeleted: number;
        stepsDeleted: number;
        at: string;
    }>;
    private idempotencyKeyFor;
    /**
     * Reject before creating anything: the counts come from the active-run index,
     * which holds exactly the rows that occupy a slot.
     */
    private assertConcurrency;
    private buildFreshSteps;
    private findIdempotentRun;
    private persistCreation;
    private rollbackCreation;
    /** Recompute the run's cached summary from the step rows after a step write. */
    private syncRunSummary;
    private requiresConfirmation;
    private assertCanReport;
    private assertToken;
    private tokenWarning;
    private newExecutionToken;
    private leaseFrom;
    private nowIso;
    private toHistoryRow;
}
export { runIndexKey, orderedSteps, runTransitionProblem };
