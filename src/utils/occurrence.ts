import { createHash } from 'node:crypto'

export type Instant = { epochSeconds: bigint; nanos: number }

export function parseInstant(value: unknown): Instant | null {
  if (typeof value !== 'string') return null
  const match =
    /^(\d{4}-\d\d-\d\d)[Tt]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,9}))?([Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
      value,
    )
  if (!match || match[6] === '-00:00') return null
  const [, date, h, m, s, fraction = '', zone] = match
  const midnight = Date.parse(date + 'T00:00:00Z')
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return null
  // Date only handles integral seconds. Fractional digits never pass through a float.
  const ms = Date.parse(date + 'T' + h + ':' + m + ':' + s + zone!.toUpperCase())
  return { epochSeconds: BigInt(ms / 1000), nanos: Number(fraction.padEnd(9, '0')) }
}

export function compareCanonicalInstant(a: Instant, b: Instant) {
  return a.epochSeconds === b.epochSeconds
    ? Math.sign(a.nanos - b.nanos)
    : a.epochSeconds < b.epochSeconds
      ? -1
      : 1
}
export function compareTimes(a: string, b: string) {
  const x = parseInstant(a),
    y = parseInstant(b)
  if (!x || !y) throw new RangeError('Invalid timestamp')
  return compareCanonicalInstant(x, y)
}
export function sameCanonicalOccurrence(a?: string, b?: string) {
  if (!a || !b) return false
  const x = parseInstant(a),
    y = parseInstant(b)
  return x && y ? compareCanonicalInstant(x, y) === 0 : a === b
}
export const looksLikeTime = (s: string) => /^\d{4}-\d\d-\d\d/.test(s)
export const PREFIX = 'schedule:v2:'
export function occurrenceIdentity(owner: string, taskId: string, scheduleId: string, value: string) {
  const t = parseInstant(value)
  const tuple = t
    ? [owner, taskId, scheduleId, t.epochSeconds.toString(), t.nanos]
    : [owner, taskId, scheduleId, value]
  return PREFIX + (t ? 'instant:' : 'opaque:') + createHash('sha256').update(JSON.stringify(tuple)).digest('hex')
}
