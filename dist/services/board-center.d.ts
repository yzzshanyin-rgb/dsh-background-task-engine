import { type RunRecord } from '../domain/records.js';
import type { TaskEngine } from './engine.js';
export declare function createBoardTask(engine: TaskEngine, sessionId: string, body: unknown): Promise<{
    taskId: string;
    title: string;
    status: "active" | "paused" | "archived";
    revision: number;
    ownerSessionId: string;
    steps: {
        stepId: string;
        title: string;
        instruction: string;
        order: number;
        required: boolean;
        completionCriteria?: string | undefined;
        retryPolicy?: "safe_retry" | "verify_before_retry" | "manual_only" | undefined;
    }[];
    createdAt: string;
    updatedAt: string;
    schemaVersion: number;
    description?: string | undefined;
    favorite?: boolean | undefined;
    tags?: string[] | undefined;
    inputs?: {
        key: string;
        label: string;
        required: boolean;
        description?: string | undefined;
        defaultValue?: string | undefined;
    }[] | undefined;
    boardCreation?: {
        requestId: string;
        fingerprint: string;
    } | undefined;
    scheduleRef?: {
        scheduleId: string;
        timingKind: string;
        timing: Record<string, unknown>;
        state: "active" | "paused" | "unlinked";
        title: string;
        createdAt: string;
        updatedAt: string;
        lastError?: string | undefined;
        nextRunAt?: string | undefined;
        replayFloorAt?: string | undefined;
        acceptOccurrencesFrom?: string | undefined;
        timeZone?: string | undefined;
    } | undefined;
    retiredScheduleIds?: string[] | undefined;
}>;
export declare function importBoardTasks(engine: TaskEngine, sessionId: string, body: unknown): Promise<{
    items: ({
        index: number;
        title: string;
        success: boolean;
        error: {
            code: string;
            message: string;
        };
        taskId?: undefined;
        revision?: undefined;
    } | {
        index: number;
        title: string;
        success: boolean;
        taskId: string;
        revision: number;
        error?: undefined;
    } | {
        index: number;
        title: string;
        success: boolean;
        error: import("../errors.js").TaskErrorPayload;
        taskId?: undefined;
        revision?: undefined;
    })[];
}>;
export declare function editBoardTask(engine: TaskEngine, sessionId: string, taskId: string, action: 'update-task' | 'copy-task' | 'set-tags' | 'set-favorite', body: Record<string, unknown>): Promise<{
    taskId: string;
    title: string;
    status: "active" | "paused" | "archived";
    revision: number;
    ownerSessionId: string;
    steps: {
        stepId: string;
        title: string;
        instruction: string;
        order: number;
        required: boolean;
        completionCriteria?: string | undefined;
        retryPolicy?: "safe_retry" | "verify_before_retry" | "manual_only" | undefined;
    }[];
    createdAt: string;
    updatedAt: string;
    schemaVersion: number;
    description?: string | undefined;
    favorite?: boolean | undefined;
    tags?: string[] | undefined;
    inputs?: {
        key: string;
        label: string;
        required: boolean;
        description?: string | undefined;
        defaultValue?: string | undefined;
    }[] | undefined;
    boardCreation?: {
        requestId: string;
        fingerprint: string;
    } | undefined;
    scheduleRef?: {
        scheduleId: string;
        timingKind: string;
        timing: Record<string, unknown>;
        state: "active" | "paused" | "unlinked";
        title: string;
        createdAt: string;
        updatedAt: string;
        lastError?: string | undefined;
        nextRunAt?: string | undefined;
        replayFloorAt?: string | undefined;
        acceptOccurrencesFrom?: string | undefined;
        timeZone?: string | undefined;
    } | undefined;
    retiredScheduleIds?: string[] | undefined;
}>;
export declare function batchStatus(engine: TaskEngine, sessionId: string, body: Record<string, unknown>): Promise<{
    items: {
        taskId: string;
        current: {
            revision: number;
            status: "active" | "paused" | "archived";
            tags: string[];
        } | null;
        scheduleReviewRequired: boolean;
    }[];
}>;
export declare function applyBatch(engine: TaskEngine, sessionId: string, value: unknown): Promise<{
    items: ({
        taskId: string;
        success: boolean;
        revision: number;
        status: "active" | "paused" | "archived";
    } | {
        current?: {
            revision: number;
            status: "active" | "paused" | "archived";
            tags: string[];
        } | undefined;
        taskId: string;
        success: boolean;
        error: import("../errors.js").TaskErrorPayload;
        revision?: undefined;
        status?: undefined;
    })[];
}>;
export declare function previewDraft(timing: unknown, count: unknown): {
    asOf: string;
    nextRunAt: string | null;
    occurrences: {
        atUtc: string;
        ruleZone: string;
        source: string;
    }[];
    warnings: string[];
    unavailableReason: string | null;
};
export declare function configureBoardSchedule(engine: TaskEngine, sessionId: string, taskId: string, body: Record<string, unknown>): Promise<{
    asOf: string;
    nextRunAt: string | null;
    occurrences: {
        atUtc: string;
        ruleZone: string;
        source: string;
    }[];
    warnings: string[];
    unavailableReason: string | null;
} | {
    taskId: string;
    revision: number;
    scheduleId: string | null;
}>;
export declare function computeTaskHealth(runs: readonly RunRecord[]): {
    sampleCount: number;
    terminalCount: number;
    successRate: number | null;
    avgExecutionMs: number | null;
    consecutiveFailures: number;
};
export declare function boardOverview(engine: TaskEngine, sessionId: string, timeZone: string, now?: Date, summaryOnly?: boolean): {
    counts: {
        running: number;
        queued: number;
        attention: number;
    };
    timeZone: string;
    hasActiveRuns: boolean;
    boardRefreshSeconds: number;
} | {
    counts: {
        running: number;
        queued: number;
        attention: number;
        succeeded: number;
        failed: number;
        enabledTasks: number;
        schedules: number;
    };
    timeZone: string;
    hasActiveRuns: boolean;
    boardRefreshSeconds: number;
};
export declare function boardRuns(engine: TaskEngine, sessionId: string, params: URLSearchParams, limit: number, now?: Date): {
    items: {
        runId: string;
        taskId: string;
        title: string;
        startedAt: string;
        finishedAt: string | null;
        status: "succeeded" | "failed" | "blocked" | "interrupted" | "queued" | "running" | "skipped";
        taskRevision: number;
        triggerType: "manual" | "schedule";
        resumesRunId: string | null;
        progress: number;
    }[];
    total: number;
    nextCursor: string | null;
    hasActiveRuns: boolean;
    boardRefreshSeconds: number;
};
export declare function boardAttention(engine: TaskEngine, sessionId: string, limit: number, cursor?: string, runs?: {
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
}[]): {
    items: {
        itemId: string;
        runId: string | null;
        taskId: string | null;
        title: string;
        reason: string;
        status: string;
        enteredAt: string;
        detail: string | null;
        recoveryRunId?: string | null;
        primaryAction: string;
        canAcknowledge?: boolean;
    }[];
    total: number;
    nextCursor: string | null;
    hasActiveRuns: boolean;
    boardRefreshSeconds: number;
};
export declare function boardDiagnostics(engine: TaskEngine, sessionId: string): Promise<{
    pluginVersion: string;
    hostVersion: null;
    schemaVersion: number;
    instanceId: `${string}-${string}-${string}-${string}-${string}`;
    storageAvailable: boolean;
    taskCount: number;
    runCount: number;
    activeRunCount: number;
    suspectedRunCount: number;
    lastRecoveryScanAt: string | null;
    lastPruneAt: string | null;
    integrityStatus: import("./engine.js").IntegrityStatus;
    integrity: {
        totalIssues: number;
        issues: {
            detail: string;
            kind: "orphan-step" | "missing-task" | "missing-snapshot-step" | "index-drift" | "active-slot-drift" | "idempotency-drift" | "progress-drift" | "expired-reservation";
            severity: "auto-fixable" | "manual";
            runId?: string;
            stepId?: string;
            taskId?: string;
            ownerSessionId?: string;
        }[];
        ok: boolean;
        runCount: number;
        stepCount: number;
        taskCount: number;
    } | null;
    unsettledScheduleOps: number;
    needsUserScheduleOps: number;
    errorCode: import("../errors.js").TaskErrorCode | null;
    capabilities: {
        executorLivenessAvailable: boolean;
        livenessVerification: string;
        autoDispatchAvailable: boolean;
        composerAvailable: boolean;
        reason: string | undefined;
        scheduleAvailable: boolean;
    } | {
        executorLivenessAvailable: boolean;
        livenessVerification: string;
        autoDispatchAvailable: false;
        composerAvailable: false;
        scheduleAvailable: boolean;
    };
}>;
