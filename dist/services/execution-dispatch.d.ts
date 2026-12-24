import type { EngineConfig } from '../config.js';
import type { RunRecord, RuntimeInputs } from '../domain/records.js';
import type { Repository } from '../storage/repository.js';
import type { AuditTrail } from './audit.js';
import type { RunService } from './run-service.js';
export interface DispatchInput {
    ownerSessionId: string;
    taskId: string;
    runId: string;
    requestId: string;
    message: string;
}
export interface DispatchResult {
    status: 'accepted' | 'rejected' | 'unavailable' | 'unknown';
    hostMessageId?: string;
}
/** Only a host integration that authorizes the exact target Session may supply this adapter. */
export interface ExecutionDispatchAdapter {
    available: boolean;
    dispatch(input: DispatchInput): Promise<DispatchResult>;
}
export declare class ExecutionDispatchService {
    private readonly repo;
    private readonly runs;
    private readonly config;
    private readonly audit;
    private readonly now;
    private readonly adapter?;
    private readonly requests;
    constructor(repo: Repository, runs: RunService, config: EngineConfig, audit: AuditTrail, now: () => string, adapter?: ExecutionDispatchAdapter | undefined);
    capabilities(): {
        autoDispatchAvailable: boolean;
        composerAvailable: boolean;
        reason: string | undefined;
    };
    start(sessionId: string, taskId: string, expectedRevision: number, requestId: string, runtimeInputs?: RuntimeInputs): Promise<{
        taskId: string;
        runId: string;
        status: "succeeded" | "failed" | "blocked" | "interrupted" | "queued" | "running" | "skipped";
        deduplicated: boolean;
        dispatch: {
            status: "pending" | "unknown" | "accepted" | "rejected" | "unavailable";
            awaitingAgent: boolean;
            canRetry: boolean;
            manualPrompt: string | null;
        };
    }>;
    retry(sessionId: string, taskId: string, runId: string, requestId: string): Promise<{
        taskId: string;
        runId: string;
        status: "succeeded" | "failed" | "blocked" | "interrupted" | "queued" | "running" | "skipped";
        deduplicated: boolean;
        dispatch: {
            status: "pending" | "unknown" | "accepted" | "rejected" | "unavailable";
            awaitingAgent: boolean;
            canRetry: boolean;
            manualPrompt: string | null;
        };
    }>;
    requestFor(run: RunRecord): {
        ownerSessionId: string;
        requestId: string;
        taskId: string;
        expectedRevision: number;
        dispatchStatus: "pending" | "unknown" | "accepted" | "rejected" | "sending" | "unavailable";
        dispatchAttempts: string[];
        createdAt: string;
        updatedAt: string;
        runId?: string | undefined;
        runtimeInputs?: Record<string, string> | undefined;
        hostMessageId?: string | undefined;
    } | undefined;
    projection(run: RunRecord, row?: {
        ownerSessionId: string;
        requestId: string;
        taskId: string;
        expectedRevision: number;
        dispatchStatus: "pending" | "unknown" | "accepted" | "rejected" | "sending" | "unavailable";
        dispatchAttempts: string[];
        createdAt: string;
        updatedAt: string;
        runId?: string | undefined;
        runtimeInputs?: Record<string, string> | undefined;
        hostMessageId?: string | undefined;
    } | undefined): {
        status: "pending" | "unknown" | "accepted" | "rejected" | "unavailable";
        awaitingAgent: boolean;
        canRetry: boolean;
        manualPrompt: string | null;
    };
    private canContinue;
    private canRetry;
    private result;
    private deliver;
    private recordDispatch;
}
