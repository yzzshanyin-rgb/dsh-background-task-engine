/**
 * Time-zone arithmetic for schedule timings.
 *
 * The 1.1.x builder pasted a wall-clock time onto *UTC's* calendar date, so a
 * daily 09:00 rule authored from Shanghai produced a DTSTART one day early
 * whenever UTC and the zone were on different dates — and the rule then fired
 * on the wrong day. Everything here works in the zone the timing is authored
 * in, and refuses a zone name the runtime does not know instead of silently
 * inventing one.
 */
export declare const DEFAULT_TIME_ZONE = "Asia/Shanghai";
declare const DAY_CODES: readonly ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
export interface ZonedParts {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
    /** 0 = Sunday, matching {@link DAY_CODES}. */
    weekday: number;
}
export declare function isValidTimeZone(timeZone: string): boolean;
export declare function requireTimeZone(timeZone: string | undefined): string;
export declare function zonedParts(timeZone: string, instant: Date): ZonedParts;
type WallClock = Pick<ZonedParts, 'year' | 'month' | 'day' | 'hour' | 'minute'> & {
    second?: number;
};
/** Choose the earlier instant in a fold and move forward by the gap otherwise. */
export declare function zonedWallClockToInstant(timeZone: string, parts: WallClock): Date;
/**
 * DTSTART for a daily or weekly wall-clock rule, expressed in the authoring
 * zone's own calendar date.
 *
 * The anchor is the next occurrence at or after "now", so a rule created at
 * 15:00 for 09:00 does not immediately catch up on a missed slot.
 */
export declare function buildWallClockRrule(timeZone: string, hour: number, minute: number, weeklyDay?: number, now?: Date, warnings?: Set<string>): {
    rrule: string;
    firstOccurrence: string;
};
export declare function isFirstFold(zone: string, date: Date): boolean;
export declare function localOccurrences(timeZone: string, rrule: string, now: Date, count: number, warnings: Set<string>): {
    zone: string;
    dates: string[];
    hour: number;
    minute: number;
} | undefined;
export declare function describeNextOccurrence(timeZone: string, rrule: string, now?: Date): string | undefined;
export { DAY_CODES };
