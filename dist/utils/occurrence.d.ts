export type Instant = {
    epochSeconds: bigint;
    nanos: number;
};
export declare function parseInstant(value: unknown): Instant | null;
export declare function compareCanonicalInstant(a: Instant, b: Instant): number;
export declare function compareTimes(a: string, b: string): number;
export declare function sameCanonicalOccurrence(a?: string, b?: string): boolean;
export declare const looksLikeTime: (s: string) => boolean;
export declare const PREFIX = "schedule:v2:";
export declare function occurrenceIdentity(owner: string, taskId: string, scheduleId: string, value: string): string;
