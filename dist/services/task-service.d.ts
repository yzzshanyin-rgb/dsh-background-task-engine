import { z } from 'zod';
import type { EngineConfig } from '../config.js';
import { type RunRecord, type RuntimeInputs, type ScheduleRef, type ScheduleTest, type TaskInputSpec, type TaskRecord, type TaskStatus } from '../domain/records.js';
import { KeyedMutex } from '../utils/mutex.js';
import type { Repository } from '../storage/repository.js';
import type { AuditTrail } from './audit.js';
import { type ScheduleAdapter, type TimingInput } from './schedule-adapter.js';
import type { ScheduleLedger } from './schedule-ledger.js';
import type { ScheduleOpRecord } from '../domain/records.js';
export declare const taskStepInputSchema: z.ZodObject<{
    stepId: z.ZodOptional<z.ZodString>;
    retryPolicy: z.ZodOptional<z.ZodEnum<{
        safe_retry: "safe_retry";
        verify_before_retry: "verify_before_retry";
        manual_only: "manual_only";
    }>>;
    title: z.ZodString;
    instruction: z.ZodString;
    completionCriteria: z.ZodOptional<z.ZodString>;
    required: z.ZodOptional<z.ZodBoolean>;
}, z.core.$strip>;
export type StepInput = z.infer<typeof taskStepInputSchema>;
export interface CreateTaskInput {
    sessionId: string;
    title?: string;
    description?: string;
    steps?: StepInput[];
    copyFromTaskId?: string;
    requestId?: string;
    favorite?: boolean;
    tags?: string[];
    inputs?: TaskInputSpec[];
}
export interface UpdateTaskInput {
    sessionId: string;
    taskId: string;
    expectedRevision: number;
    title?: string;
    description?: string;
    steps?: StepInput[];
    status?: 'active' | 'paused';
    tags?: string[];
    favorite?: boolean;
    inputs?: TaskInputSpec[];
    expectedStatus?: TaskStatus;
    source?: 'board';
}
export interface ListTasksInput {
    sessionId: string;
    status?: TaskStatus;
    query?: string;
    limit?: number;
    cursor?: string;
    favorite?: boolean;
    tag?: string;
    tags?: string[];
    schedule?: 'any' | 'none' | 'active' | 'paused';
    runStatus?: string;
    sort?: 'updated' | 'created' | 'last-run' | 'name' | 'next';
}
export interface TaskSummaryRow {
    taskId: string;
    title: string;
    status: TaskStatus;
    revision: number;
    stepCount: number;
    description?: string;
    favorite: boolean;
    tags: string[];
    inputs?: TaskInputSpec[];
    createdAt: string;
    updatedAt: string;
    schedule: {
        scheduleId: string;
        state: ScheduleRef['state'];
        timing: string;
    } | null;
    lastRun: {
        runId: string;
        status: string;
        startedAt: string;
    } | null;
    board?: {
        ref: ScheduleRef | undefined;
        lastRun: RunRecord | null;
        latestScheduled: RunRecord | null;
        latestSuccess: RunRecord | null;
    };
}
export declare function normalizeTaskTags(input: string[]): string[];
export declare const MAX_RUNTIME_INPUTS = 5;
export declare const MAX_RUNTIME_INPUTS_BYTES = 6144;
export declare function normalizeTaskInputs(input: unknown[]): TaskInputSpec[];
export declare function missingScheduleInputDefaults(specs: readonly TaskInputSpec[] | undefined): string[];
export declare function canonicalRuntimeInputs(inputs: RuntimeInputs | undefined): string;
export declare function resolveRuntimeInputs(specs: readonly TaskInputSpec[] | undefined, provided: Record<string, string> | undefined, mode?: 'manual' | 'schedule'): RuntimeInputs | undefined;
export declare class TaskService {
    private readonly repo;
    private readonly config;
    private readonly audit;
    private readonly schedules;
    private readonly ledger;
    private readonly now;
    private readonly ownerLock;
    private readonly expireQueuedRuns?;
    private readonly inFlightTests;
    private readonly reviews;
    private readonly unsavedTests;
    testState(test: ScheduleTest, runs: RunRecord[]): {
        correlation: string;
        run: {
            runId: string;
            taskId: string;
            taskRevision: number;
            taskOwnerSessionId: string;
            sessionId: string;
            status: "succeeded" | "failed" | "blocked" | "interrupted" | "queued" | "running" | "skipped";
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
            pruneCutoff?: string | undefined;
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
            runtimeInputs?: Record<string, string> | undefined;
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
            failureCategory?: "agent_error" | "tool_error" | "timeout" | "permission" | "missing_input" | "external_side_effect" | "unknown" | undefined;
            needsUserConfirmation?: boolean | undefined;
            recoveryConfirmation?: {
                sourceRunId: string;
                failedStepIds: string[];
                confirmedAt: string;
                confirmationNote?: string | undefined;
            } | undefined;
        } | null;
        reviewState: string;
        reviewAfter: string | null;
    };
    constructor(repo: Repository, config: EngineConfig, audit: AuditTrail, schedules: ScheduleAdapter, ledger: ScheduleLedger, now?: () => string, ownerLock?: KeyedMutex, expireQueuedRuns?: ((sessionId: string) => Promise<number>) | undefined);
    create(input: CreateTaskInput): Promise<TaskRecord>;
    private createTask;
    private normaliseSteps;
    list(input: ListTasksInput, board?: boolean): {
        items: TaskSummaryRow[];
        nextCursor?: string;
    };
    private toSummaryRow;
    get(owner: string, taskId: string, options?: {
        includeRuns?: boolean;
    }): {
        task: TaskRecord;
        recentRuns: RunRecord[];
    };
    update(input: UpdateTaskInput): Promise<TaskRecord>;
    private updateTask;
    private patchScheduleRef;
    archive(input: {
        sessionId: string;
        taskId: string;
        expectedRevision: number;
    }): Promise<TaskRecord>;
    private archiveTask;
    private checkScheduleRevision;
    scheduleCreate(input: {
        sessionId: string;
        taskId: string;
        expectedRevision?: number;
        timing: TimingInput;
    }): Promise<TaskRecord & {
        scheduleId: string;
    }>;
    private createSchedule;
    scheduleUpdate(input: {
        sessionId: string;
        taskId: string;
        expectedRevision?: number;
        timing: TimingInput;
    }): Promise<TaskRecord>;
    private updateSchedule;
    scheduleSetActive(input: {
        sessionId: string;
        taskId: string;
        expectedRevision?: number;
        active: boolean;
    }): Promise<{
        task: TaskRecord;
        changed: boolean;
    }>;
    private setScheduleActive;
    scheduleDelete(input: {
        sessionId: string;
        taskId: string;
        expectedRevision?: number;
    }): Promise<{
        task: TaskRecord;
        alreadyGone: boolean;
    }>;
    private deleteSchedule;
    /**
     * Journal rows for one task, newest last.
     *
     * A row that never left pending/processing/reconciling is exactly the
     * evidence the PRD asks us to keep when the host and local record disagree.
     */
    scheduleOperations(sessionId: string, taskId: string): ScheduleOpRecord[];
    retryScheduleOperation(input: Parameters<ScheduleLedger['retry']>[0]): Promise<{
        task: TaskRecord;
        op: ScheduleOpRecord;
    }>;
    /** Settle journals left behind by a previous boot; safe to call repeatedly. */
    reconcileSchedules(): Promise<{
        checked: number;
        settled: number;
        ambiguous: number;
        failed: number;
        checkedAt: string;
        notes: string[];
    }>;
    scheduleStatus(input: {
        sessionId: string;
        taskId: string;
    }): Promise<{
        ref: ScheduleRef | null;
        live: {
            status?: string;
            scheduledAt?: string;
            title?: string;
        } | null;
        available: boolean;
    }>;
    latestBoardRuns(sessionId: string, tasks: readonly {
        taskId: string;
        scheduleId?: string;
    }[], includeResults?: boolean): Map<string, {
        scheduleId: string | undefined;
        lastRun: RunRecord | null;
        latestScheduled: RunRecord | null;
        latestSuccess: RunRecord | null;
    }>;
    latestScheduledRun(sessionId: string, taskId: string, scheduleId: string, occurrenceKey?: string): RunRecord | null;
    boardSchedule(sessionId: string, task: TaskRecord): Promise<{
        scheduleId: string;
        state: "active" | "paused" | "unlinked";
        timingKind: string;
        timing: Record<string, unknown>;
        nextRunAt: string | null;
        nextRunSource: string | null;
        hostStatus: string;
        hostScheduledAt: string | null;
        lastError: string | null;
        canTest: boolean;
        pastDue: boolean;
        latestScheduledRun: {
            runId: string;
            taskId: string;
            taskRevision: number;
            taskOwnerSessionId: string;
            sessionId: string;
            status: "succeeded" | "failed" | "blocked" | "interrupted" | "queued" | "running" | "skipped";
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
            pruneCutoff?: string | undefined;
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
            runtimeInputs?: Record<string, string> | undefined;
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
            failureCategory?: "agent_error" | "tool_error" | "timeout" | "permission" | "missing_input" | "external_side_effect" | "unknown" | undefined;
            needsUserConfirmation?: boolean | undefined;
            recoveryConfirmation?: {
                sourceRunId: string;
                failedStepIds: string[];
                confirmedAt: string;
                confirmationNote?: string | undefined;
            } | undefined;
        } | null;
        latestDelivery: {
            scheduledAt: string;
            deliveredAt: string;
            run: {
                runId: string;
                taskId: string;
                taskRevision: number;
                taskOwnerSessionId: string;
                sessionId: string;
                status: "succeeded" | "failed" | "blocked" | "interrupted" | "queued" | "running" | "skipped";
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
                pruneCutoff?: string | undefined;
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
                runtimeInputs?: Record<string, string> | undefined;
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
                failureCategory?: "agent_error" | "tool_error" | "timeout" | "permission" | "missing_input" | "external_side_effect" | "unknown" | undefined;
                needsUserConfirmation?: boolean | undefined;
                recoveryConfirmation?: {
                    sourceRunId: string;
                    failedStepIds: string[];
                    confirmedAt: string;
                    confirmationNote?: string | undefined;
                } | undefined;
            } | null;
            correlation: string;
            reviewAfter: string | undefined;
            reviewState: string;
        } | null;
        latestTest: {
            deliveredAt: string | null;
            trackUntil: string;
            canCorrelate: boolean;
            errorCode: string | null;
            correlation: string;
            run: {
                runId: string;
                taskId: string;
                taskRevision: number;
                taskOwnerSessionId: string;
                sessionId: string;
                status: "succeeded" | "failed" | "blocked" | "interrupted" | "queued" | "running" | "skipped";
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
                pruneCutoff?: string | undefined;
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
                runtimeInputs?: Record<string, string> | undefined;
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
                failureCategory?: "agent_error" | "tool_error" | "timeout" | "permission" | "missing_input" | "external_side_effect" | "unknown" | undefined;
                needsUserConfirmation?: boolean | undefined;
                recoveryConfirmation?: {
                    sourceRunId: string;
                    failedStepIds: string[];
                    confirmedAt: string;
                    confirmationNote?: string | undefined;
                } | undefined;
            } | null;
            reviewState: string;
            reviewAfter: string | null;
            testId: string;
            requestStatus: "pending" | "requesting" | "accepted" | "rejected" | "uncertain";
            requestedAt: string;
            dismissedAt: string | null;
        } | null;
    } | null>;
    reviewScheduleTest(input: {
        sessionId: string;
        taskId: string;
        scheduleId: string;
        expectedRevision: number;
        previousTestId: string;
        dismiss?: boolean;
    }): Promise<{
        testId: string;
        dismissed: boolean;
    } | {
        testId: string;
        requestStatus: "pending" | "requesting" | "accepted" | "rejected" | "uncertain";
        reviewToken: `${string}-${string}-${string}-${string}-${string}` | null;
        reviewState: string;
        runId: string | null;
    }>;
    testSchedule(input: {
        sessionId: string;
        taskId: string;
        scheduleId: string;
        expectedRevision: number;
        requestId: string;
        previousTestId?: string;
        reviewToken?: string;
        confirmed: boolean;
    }): Promise<{
        testId: string;
        taskId: string;
        ownerSessionId: string;
        scheduleId: string;
        requestId: string;
        requestedAt: string;
        requestStatus: "pending" | "requesting" | "accepted" | "rejected" | "uncertain";
        dismissedAt?: string | undefined;
        reusesTestId?: string | undefined;
        occurrenceKey?: string | undefined;
        deliveredAt?: string | undefined;
        errorCode?: string | undefined;
    }>;
    scheduleRunNow(input: {
        sessionId: string;
        taskId: string;
        scheduleId?: string;
    }): Promise<{
        pending: boolean;
        rejected?: boolean;
        occurrenceKey?: string;
        deliveredAt?: string;
    }>;
}
