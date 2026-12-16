/**
 * DSH Schedule adapter (PRD 4.5, 8.3, FR-002, FR-008; acceptance 14.3).
 *
 * The plugin never implements its own scheduler: occurrences, catch-up and
 * delivery are owned by `ctx.schedule`. This adapter only
 *  - translates the plugin's timing input into a documented host timing,
 *  - stores the returned scheduleId on the task (`scheduleRef`),
 *  - maps host failures onto TASK_SCHEDULE_* codes so a failed rule update is
 *    never reported as success.
 *
 * When `ctx.schedule` is not mounted every method throws
 * TASK_SCHEDULE_UNAVAILABLE and manual task execution keeps working
 * (PRD FR-012).
 */
import type { ScheduleRecordLike, ScheduleServiceLike } from '../host.js';
export type TimingInput = {
    kind: 'at';
    at: string;
} | {
    kind: 'every';
    everySeconds: number;
} | {
    kind: 'rrule';
    rrule: string;
} | {
    kind: 'cron';
    expression: string;
    timeZone?: string;
} | {
    kind: 'daily';
    hour: number;
    minute: number;
    timeZone?: string;
} | {
    kind: 'weekly';
    dayOfWeek: number;
    hour: number;
    minute: number;
    timeZone?: string;
};
/** Lowest interval the host Schedule accepts, in seconds. */
export declare const MIN_EVERY_SECONDS = 60;
export interface HostTiming {
    kind: string;
    [key: string]: unknown;
}
/** Next occurrence for display, or undefined when the rule cannot be parsed. */
export declare function describeNextRun(timing: HostTiming, now?: Date, anchor?: string): string | undefined;
/** Compare supported schedule forms without treating formatting as a rule change. */
export declare function sameScheduleTiming(left: unknown, right: unknown): boolean;
export declare function scheduleTimingMetadata(timing: HostTiming, scheduledAt?: string): {
    nextRunAt: string | undefined;
    timeZone: string | undefined;
};
export declare function toHostTiming(input: TimingInput, now?: Date): HostTiming;
/** Read-only estimates. Keep a single anchor and one advancing Cron iterator. */
export declare function previewSchedule(input: TimingInput, now: Date, count?: number): {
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
export declare function describeTiming(timing: TimingInput | HostTiming, originalKind?: string): string;
export interface CreateScheduleResult {
    scheduleId: string;
    entry: ScheduleRecordLike;
}
export declare class ScheduleAdapter {
    private readonly source;
    private readonly log?;
    constructor(source: ScheduleServiceLike | (() => ScheduleServiceLike | undefined) | undefined, log?: {
        warn(...args: unknown[]): void;
    } | undefined);
    private get schedule();
    get available(): boolean;
    private require;
    create(input: {
        taskId: string;
        taskTitle: string;
        timing: TimingInput;
        sessionId: string;
        now?: Date;
    }): Promise<CreateScheduleResult>;
    update(input: {
        scheduleId: string;
        patch: {
            timing?: TimingInput;
            title?: string;
            prompt?: string;
            active?: boolean;
        };
        sessionId: string;
        now?: Date;
    }): Promise<ScheduleRecordLike>;
    remove(scheduleId: string, sessionId: string): Promise<{
        deleted: boolean;
        alreadyGone: boolean;
    }>;
    view(scheduleId: string): Promise<ScheduleRecordLike | undefined>;
    /**
     * Every live schedule whose delivery prompt names this task.
     *
     * Reconciliation needs this after a crash between "host created the rule" and
     * "we stored its id": the only link left is the prompt we injected.
     */
    findByTaskId(taskId: string, sessionId: string): Promise<ScheduleRecordLike[]>;
    /**
     * Any rule that mentions this task at all, matched loosely.
     *
     * Reconciliation uses it as a second opinion before declaring that a create
     * never happened: a host that rewrites the prompt would otherwise make a live
     * rule look absent, and marking the journal row `failed` would invite a
     * duplicate rule on retry.
     */
    hasTaskHint(taskId: string, _sessionId: string): Promise<boolean>;
    /** Page through every host rule; an unreadable page is an error, not an empty answer. */
    private scanRules;
    runNow(scheduleId: string, sessionId?: string): Promise<{
        pending: boolean;
        rejected?: boolean;
        occurrenceKey?: string;
        deliveredAt?: string;
    }>;
    private withTiming;
    private wrap;
}
/** Loose staleness helper used by diagnostics (kept here to avoid cycles). */
export declare function scheduleLooksStale(scheduledAt: string | undefined, minutes: number): boolean;
