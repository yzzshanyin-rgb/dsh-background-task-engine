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

export const DEFAULT_TIME_ZONE = 'Asia/Shanghai';

const DAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;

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

export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || timeZone.trim() === '') return false;
  try {
    // Throws RangeError for an unknown zone; the check is the constructor itself.
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function requireTimeZone(timeZone: string | undefined): string {
  const zone = timeZone === undefined || timeZone.trim() === '' ? DEFAULT_TIME_ZONE : timeZone.trim();
  if (!isValidTimeZone(zone)) {
    throw new Error(`未知的时区名“${zone}”，请使用 IANA 时区（例如 Asia/Shanghai、Europe/Berlin）。`);
  }
  return zone;
}

export function zonedParts(timeZone: string, instant: Date): ZonedParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
  });
  const parts = formatter.formatToParts(instant);
  const value = (type: string): string => parts.find((part) => part.type === type)?.value ?? '0';
  const weekdayName = value('weekday');
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(weekdayName);
  return {
    year: Number(value('year')),
    month: Number(value('month')),
    day: Number(value('day')),
    // `hour12: false` still yields 24 for midnight in some ICU versions.
    hour: Number(value('hour')) % 24,
    minute: Number(value('minute')),
    second: Number(value('second')),
    weekday: weekday === -1 ? 0 : weekday,
  };
}

/** Offset of `timeZone` from UTC, in minutes, at the given instant. */
function offsetMinutes(timeZone: string, instantMs: number): number {
  const parts = zonedParts(timeZone, new Date(instantMs));
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return (asUtc - instantMs) / 60_000;
}

/**
 * The UTC instant of a wall-clock time in `timeZone`.
 *
 * Two passes: the first offset is computed at the naive instant, the second at
 * the corrected one, which settles the hours around a DST transition. A time
 * that does not exist (spring forward) lands on the instant after the gap
 * instead of throwing.
 */
export function zonedWallClockToInstant(
  timeZone: string,
  parts: { year: number; month: number; day: number; hour: number; minute: number },
): Date {
  const naive = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0);
  let candidate = naive - offsetMinutes(timeZone, naive) * 60_000;
  candidate = naive - offsetMinutes(timeZone, candidate) * 60_000;
  return new Date(candidate);
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function stamp(parts: { year: number; month: number; day: number; hour: number; minute: number }): string {
  return `${parts.year}${pad(parts.month)}${pad(parts.day)}T${pad(parts.hour)}${pad(parts.minute)}00`;
}

/**
 * DTSTART for a daily or weekly wall-clock rule, expressed in the authoring
 * zone's own calendar date.
 *
 * The anchor is the next occurrence at or after "now", so a rule created at
 * 15:00 for 09:00 does not immediately catch up on a missed slot.
 */
export function buildWallClockRrule(
  timeZone: string,
  hour: number,
  minute: number,
  weeklyDay?: number,
  now: Date = new Date(),
): { rrule: string; firstOccurrence: string } {
  const zone = requireTimeZone(timeZone);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error('hour 必须是 0–23 的整数');
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) throw new Error('minute 必须是 0–59 的整数');

  const today = zonedParts(zone, now);
  let anchorDayOffset = 0;
  if (weeklyDay !== undefined) {
    const target = ((weeklyDay % 7) + 7) % 7;
    anchorDayOffset = (target - today.weekday + 7) % 7;
  }
  const wallClockAtOffset = (days: number) => {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + days));
    return zonedWallClockToInstant(zone, {
      year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(),
      hour, minute,
    });
  };
  let anchor = wallClockAtOffset(anchorDayOffset);
  if (anchor.getTime() < now.getTime()) {
    anchor = wallClockAtOffset(anchorDayOffset + (weeklyDay === undefined ? 1 : 7));
  }

  const localAnchor = zonedParts(zone, anchor);
  const dayPart = weeklyDay !== undefined ? `;BYDAY=${DAY_CODES[localAnchor.weekday]}` : '';
  const freq = weeklyDay !== undefined ? 'WEEKLY' : 'DAILY';
  const rrule = `DTSTART;TZID=${zone}:${stamp(localAnchor)}\nRRULE:FREQ=${freq}${dayPart}`;
  return { rrule, firstOccurrence: anchor.toISOString() };
}

/** Human description of when a daily/weekly rule next fires, in its own zone. */
export function describeNextOccurrence(timeZone: string, rrule: string, now: Date = new Date()): string | undefined {
  const match = /DTSTART;TZID=([^:]+):(\d{8}T\d{4})/.exec(rrule);
  if (match === null) return undefined;
  const zone = match[1] ?? timeZone;
  const text = match[2] ?? '';
  const year = Number(text.slice(0, 4));
  const month = Number(text.slice(4, 6));
  const day = Number(text.slice(6, 8));
  const hour = Number(text.slice(9, 11));
  const minute = Number(text.slice(11, 13));
  if (!isValidTimeZone(zone) || [year, month, day, hour, minute].some((value) => !Number.isFinite(value))) {
    return undefined;
  }
  const rule = /^RRULE:(.+)$/m.exec(rrule)?.[1]?.trim();
  if (!rule) return undefined;
  const fields = new Map(rule.split(';').map(part => part.split('=', 2) as [string, string]));
  const weekly = fields.get('FREQ') === 'WEEKLY';
  if (!weekly && fields.get('FREQ') !== 'DAILY') return undefined;
  if ([...fields.keys()].some(key => !['FREQ', 'INTERVAL', 'BYDAY'].includes(key))) return undefined;
  const anchor = new Date(Date.UTC(year, month - 1, day));
  const byDay = fields.get('BYDAY');
  if (byDay && (!weekly || byDay !== DAY_CODES[anchor.getUTCDay()])) return undefined;
  const interval = Number(fields.get('INTERVAL') ?? 1);
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 366) return undefined;
  const stepDays = interval * (weekly ? 7 : 1);
  const nowLocal = zonedParts(zone, now);
  const today = Date.UTC(nowLocal.year, nowLocal.month - 1, nowLocal.day);
  const stepMs = stepDays * 86_400_000;
  const elapsed = Math.max(0, Math.floor((today - anchor.getTime()) / stepMs));
  function atOffset(step: number) {
    const date = new Date(anchor.getTime() + step * stepMs);
    return zonedWallClockToInstant(zone, { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1,
      day: date.getUTCDate(), hour, minute });
  }
  let instant: Date;
  try {
    instant = atOffset(elapsed);
    if (instant.getTime() < now.getTime()) instant = atOffset(elapsed + 1);
  } catch { return undefined; }
  return `${instant.toISOString()}（${zone} 当地时间 ${pad(hour)}:${pad(minute)}）`;
}

export { DAY_CODES };
