/**
 * Schedule operation journal.
 *
 * The host owns the schedule; the task row owns the reference to it. Those are
 * two writes that cannot be one transaction, so every mutation leaves a row
 * behind *before* the host is called. If the process dies in between, the next
 * boot finds the row and either finishes the job or reports exactly what it
 * could not decide — it never assumes the call did not happen, and it never
 * blindly creates or deletes a second time.
 */
import { KeyedMutex } from '../utils/mutex.js';
import type { ScheduleAction, ScheduleOpRecord, TaskRecord } from '../domain/records.js';
import type { AuditTrail } from './audit.js';
import type { Repository } from '../storage/repository.js';
import { type ScheduleAdapter, type TimingInput } from './schedule-adapter.js';
export interface ScheduleOpInput {
    action: ScheduleAction;
    task: TaskRecord;
    sessionId: string;
    scheduleId?: string;
    timing?: TimingInput;
    taskStatus?: TaskRecord['status'];
}
export interface ReconcileReport {
    checked: number;
    settled: number;
    ambiguous: number;
    failed: number;
    checkedAt: string;
    notes: string[];
}
export declare class ScheduleLedger {
    private readonly repo;
    private readonly adapter;
    private readonly audit;
    private readonly now;
    private readonly ownerLock;
    constructor(repo: Repository, adapter: ScheduleAdapter, audit: AuditTrail, now: () => Date, ownerLock?: KeyedMutex);
    /**
     * Journal one mutation.
     *
     * Persist `processing` before calling the host. A crash in that phase leaves
     * the outcome uncertain until reconciliation can compare the records.
     */
    run<T>(input: ScheduleOpInput, work: (op: ScheduleOpRecord) => Promise<T>): Promise<{
        result: T;
        op: ScheduleOpRecord;
    }>;
    /** Reconcile persisted intents under the same owner lock as live mutations. */
    reconcile(): Promise<ReconcileReport>;
    /** Retry a single journal entry without sending a schedule mutation to the host. */
    retry(input: {
        sessionId: string;
        taskId: string;
        operationId: string;
        expectedRevision: number;
        confirmed: boolean;
    }): Promise<{
        task: TaskRecord;
        op: ScheduleOpRecord;
    }>;
    private reconcileOperation;
    private matchesLocalRef;
    /** Human description of the journal row, for diagnostics and the UI. */
    describe(op: ScheduleOpRecord): string;
    private mark;
}
