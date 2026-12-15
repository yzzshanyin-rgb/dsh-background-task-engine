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

const DAY_MS = 86_400_000;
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

const formatters = new Map<string, Intl.DateTimeFormat>();

export function zonedParts(timeZone: string, instant: Date): ZonedParts {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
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
    if (formatters.size >= 32) formatters.delete(formatters.keys().next().value!);
    formatters.set(timeZone, formatter);
  }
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

type WallClock = Pick<ZonedParts, 'year' | 'month' | 'day' | 'hour' | 'minute'> & { second?: number };

function wallClockMillis(parts: WallClock): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second ?? 0);
}

/** Choose the earlier instant in a fold and move forward by the gap otherwise. */
export function zonedWallClockToInstant(timeZone: string, parts: WallClock): Date {
  const naive = wallClockMillis(parts);
  const offsets = new Set([-DAY_MS, 0, DAY_MS].map(delta => offsetMinutes(timeZone, naive + delta)));
  const candidates = [...offsets].map(offset => naive - offset * 60_000).sort((a, b) => a - b);
  const exact = candidates.find(candidate => wallClockMillis(zonedParts(timeZone, new Date(candidate))) === naive);
  if (exact !== undefined) return new Date(exact);
  const afterGap = candidates.find(candidate => wallClockMillis(zonedParts(timeZone, new Date(candidate))) > naive);
  if (afterGap === undefined) throw new Error('无法解析定时规则的本地时间。');
  return new Date(afterGap);
}

function calendarTime(date: Date, hour: number, minute: number, second = 0): WallClock {
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour, minute, second };
}

function occurrence(zone: string, parts: WallClock): Date | undefined {
  const instant = zonedWallClockToInstant(zone, parts);
  return wallClockMillis(zonedParts(zone, instant)) === wallClockMillis(parts) ? instant : undefined;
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
  warnings?: Set<string>,
): { rrule: string; firstOccurrence: string } {
  const zone = requireTimeZone(timeZone);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error('hour 必须是 0–23 的整数');
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) throw new Error('minute 必须是 0–59 的整数');

  if (weeklyDay !== undefined && !Number.isInteger(weeklyDay)) throw new Error('weekday 必须是整数');
  const today = zonedParts(zone, now);
  let anchorDayOffset = 0;
  if (weeklyDay !== undefined) {
    const target = ((weeklyDay % 7) + 7) % 7;
    anchorDayOffset = (target - today.weekday + 7) % 7;
  }
  // An absent wall-clock slot cannot anchor a recurring rule.
  const stride = weeklyDay === undefined ? 1 : 7;
  let localAnchor: WallClock;
  let anchor: Date | undefined;
  do {
    localAnchor = calendarTime(new Date(Date.UTC(today.year, today.month - 1, today.day + anchorDayOffset)), hour, minute);
    anchor = occurrence(zone, localAnchor);
    if (!anchor && zonedWallClockToInstant(zone,localAnchor)>now) warnings?.add('dst_gap_skipped');
    anchorDayOffset += stride;
  } while (anchor === undefined || anchor.getTime() < now.getTime());

  const dayPart = weeklyDay !== undefined ? `;BYDAY=${DAY_CODES[((weeklyDay % 7) + 7) % 7]}` : '';
  const freq = weeklyDay !== undefined ? 'WEEKLY' : 'DAILY';
  const rrule = `DTSTART;TZID=${zone}:${stamp(localAnchor)}\nRRULE:FREQ=${freq}${dayPart}`;
  return { rrule, firstOccurrence: anchor.toISOString() };
}

export function isFirstFold(zone: string, date: Date) {
  const local = wallClockMillis(zonedParts(zone, date));
  const later = local - offsetMinutes(zone, date.getTime() + DAY_MS) * 60000;
  return later > date.getTime() && wallClockMillis(zonedParts(zone, new Date(later))) === local;
}

export function localOccurrences(
  timeZone: string,
  rrule: string,
  now: Date,
  count: number,
  warnings: Set<string>,
) {
  if (rrule.trim().split(/\r?\n/).length !== 2) return undefined;
  const match = /^DTSTART(?:;TZID=([^:\r\n]+))?:(\d{8}T\d{6})(Z)?\r?$/im.exec(rrule);
  if (!match || (match[1] && match[3])) return undefined;
  const zone = match[3] ? 'UTC' : (match[1] ?? timeZone);
  if (!isValidTimeZone(zone)) return undefined;
  const stamp = match[2]!;
  const year = Number(stamp.slice(0, 4));
  const month = Number(stamp.slice(4, 6));
  const day = Number(stamp.slice(6, 8));
  const hour = Number(stamp.slice(9, 11));
  const minute = Number(stamp.slice(11, 13));
  const second = Number(stamp.slice(13, 15));
  const anchor = new Date(Date.UTC(year, month - 1, day));
  if (
    anchor.getUTCFullYear() !== year ||
    anchor.getUTCMonth() !== month - 1 ||
    anchor.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    return undefined;

  const rule = /^RRULE:(.+)$/im.exec(rrule)?.[1]?.trim().toUpperCase();
  if (!rule) return undefined;
  const fields = new Map(rule.split(';').map(part => part.split('=', 2) as [string, string]));
  const weekly = fields.get('FREQ') === 'WEEKLY';
  if (!weekly && fields.get('FREQ') !== 'DAILY') return undefined;
  if ([...fields.keys()].some(key => !['FREQ', 'INTERVAL', 'BYDAY', 'WKST'].includes(key))) return undefined;
  if (fields.has('WKST') && fields.get('WKST') !== 'MO') return undefined;
  const interval = Number(fields.get('INTERVAL') ?? 1);
  if (!Number.isSafeInteger(interval) || interval < 1 || interval > 366) return undefined;
  const byDay = fields.get('BYDAY');
  const toMondayBased = (day: number) => (day + 6) % 7;
  const anchorDay = toMondayBased(anchor.getUTCDay());
  const weekdays = byDay ? byDay.split(',').map(code => DAY_CODES.findIndex(day => day === code)) : [];
  if (byDay && (!weekly || weekdays.some(day => day < 0))) return undefined;
  const offsets = weekly ? (byDay ? weekdays.map(toMondayBased).sort((a, b) => a - b) : [anchorDay]) : [0];
  const base = anchor.getTime() - (weekly ? anchorDay * DAY_MS : 0);
  const period = interval * (weekly ? 7 : 1) * DAY_MS;
  const local = zonedParts(zone, now);
  const today = Date.UTC(local.year, local.month - 1, local.day);
  const elapsed = Math.max(0, Math.floor((today - base) / period));
  const dates: string[] = [];
  for (let step = elapsed; step < elapsed + count + 8; step += 1) {
    for (const offset of offsets) {
      const date = new Date(base + step * period + offset * DAY_MS);
      if (date < anchor) continue;
      const wall = calendarTime(date, hour, minute, second);
      const instant = occurrence(zone, wall);
      if (!instant && zonedWallClockToInstant(zone, wall) > now) warnings.add('dst_gap_skipped');
      if (instant && instant > now && dates.at(-1) !== instant.toISOString()) {
        if (isFirstFold(zone, instant)) warnings.add('dst_fold_first');
        dates.push(instant.toISOString());
        if (dates.length === count) return { zone, dates, hour, minute };
      }
    }
  }
  warnings.add('search_limit');
  return { zone, dates, hour, minute };
}

export function describeNextOccurrence(
  timeZone: string,
  rrule: string,
  now: Date = new Date(),
): string | undefined {
  const result = localOccurrences(timeZone, rrule, now, 1, new Set());
  if (!result?.dates.length) return undefined;
  return result.dates[0] + '（' + result.zone + ' 当地时间 ' + pad(result.hour) + ':' + pad(result.minute) + '）';
}

export { DAY_CODES };
