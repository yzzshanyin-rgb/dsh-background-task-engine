import { describe, expect, it } from 'vitest'
import { describeNextRun, sameScheduleTiming } from '../../src/services/schedule-adapter.js'

import {
  DEFAULT_TIME_ZONE,
  buildWallClockRrule,
  describeNextOccurrence,
  isValidTimeZone,
  requireTimeZone,
  zonedParts,
  zonedWallClockToInstant,
} from '../../src/services/schedule-time.js'

describe('time zone validation', () => {
  it('accepts real IANA names and rejects free text', () => {
    expect(isValidTimeZone('Asia/Shanghai')).toBe(true)
    expect(isValidTimeZone('America/New_York')).toBe(true)
    expect(isValidTimeZone('UTC')).toBe(true)
    expect(isValidTimeZone('Mars/Olympus')).toBe(false)
    expect(isValidTimeZone('')).toBe(false)
  })

  it('falls back to the documented default when no zone is given', () => {
    expect(requireTimeZone(undefined)).toBe(DEFAULT_TIME_ZONE)
    expect(requireTimeZone('  ')).toBe(DEFAULT_TIME_ZONE)
  })

  it('names the offending zone instead of failing silently', () => {
    expect(() => requireTimeZone('Asia/Shanghia')).toThrow(/未知的时区名/)
  })
})

describe('wall clock conversion', () => {
  it('converts a Shanghai wall clock to its UTC instant', () => {
    const instant = zonedWallClockToInstant('Asia/Shanghai', { year: 2026, month: 11, day: 26, hour: 9, minute: 0 })
    expect(instant.toISOString()).toBe('2026-11-26T01:00:00.000Z')
  })

  it('keeps the wall clock across a daylight-saving change', () => {
    // 2026-03-08 is the US spring-forward day: 09:00 local is 13:00Z afterwards.
    const before = zonedWallClockToInstant('America/New_York', { year: 2026, month: 3, day: 7, hour: 9, minute: 0 })
    const after = zonedWallClockToInstant('America/New_York', { year: 2026, month: 3, day: 8, hour: 9, minute: 0 })
    expect(before.toISOString()).toBe('2026-03-07T14:00:00.000Z')
    expect(after.toISOString()).toBe('2026-03-08T13:00:00.000Z')
  })

  it('reads calendar parts in the requested zone', () => {
    // 16:30Z is already the next day in Shanghai.
    const parts = zonedParts('Asia/Shanghai', new Date('2026-11-26T16:30:00.000Z'))
    expect(parts).toMatchObject({ year: 2026, month: 11, day: 27, hour: 0, minute: 30 })
  })
})

describe('daily rule DTSTART', () => {
  it('uses the target zone calendar date, not the UTC one', () => {
    // 23:30 in Shanghai is still 2026-11-26 in UTC (15:30Z); a 09:00 rule must
    // therefore start on 2026-11-27, the next Shanghai day.
    const now = new Date('2026-11-26T15:30:00.000Z')
    const { rrule, firstOccurrence } = buildWallClockRrule('Asia/Shanghai', 9, 0, undefined, now)
    expect(rrule).toBe('DTSTART;TZID=Asia/Shanghai:20261127T090000\nRRULE:FREQ=DAILY')
    expect(firstOccurrence).toBe('2026-11-27T01:00:00.000Z')
  })

  it('does not immediately catch up on a slot that already passed today', () => {
    const now = new Date('2026-11-26T03:00:00.000Z') // 11:00 Shanghai
    const { rrule, firstOccurrence } = buildWallClockRrule('Asia/Shanghai', 9, 0, undefined, now)
    expect(rrule).toContain('DTSTART;TZID=Asia/Shanghai:20261127T090000')
    expect(firstOccurrence).toBe('2026-11-27T01:00:00.000Z')
  })

  it('keeps today when the slot is still ahead', () => {
    const now = new Date('2026-11-25T20:00:00.000Z') // 04:00 Shanghai on the 26th
    const { rrule, firstOccurrence } = buildWallClockRrule('Asia/Shanghai', 9, 0, undefined, now)
    expect(rrule).toContain('20261126T090000')
    expect(firstOccurrence).toBe('2026-11-26T01:00:00.000Z')
  })

  it('anchors a weekly rule on the requested weekday in that zone', () => {
    const now = new Date('2026-11-26T02:00:00.000Z') // Thursday 10:00 Shanghai
    const { rrule, firstOccurrence } = buildWallClockRrule('Asia/Shanghai', 8, 30, 1, now) // Monday
    expect(rrule).toBe('DTSTART;TZID=Asia/Shanghai:20261130T083000\nRRULE:FREQ=WEEKLY;BYDAY=MO')
    expect(firstOccurrence).toBe('2026-11-30T00:30:00.000Z')
  })

  it('refuses out-of-range wall clock values', () => {
    expect(() => buildWallClockRrule('Asia/Shanghai', 24, 0)).toThrow(/hour/)
    expect(() => buildWallClockRrule('Asia/Shanghai', 9, 61)).toThrow(/minute/)
  })
})

describe('human description', () => {
  it('describes the next occurrence in the rule zone', () => {
    const text = describeNextOccurrence('Asia/Shanghai', 'DTSTART;TZID=Asia/Shanghai:20261126T090000\nRRULE:FREQ=DAILY')
    expect(text).toContain('Asia/Shanghai')
  })

  it('returns undefined for a rule without a zoned DTSTART', () => {
    expect(describeNextOccurrence('Asia/Shanghai', 'RRULE:FREQ=DAILY')).toBeUndefined()
  })
})

describe('host-compatible timing bounds', () => {
  it('rejects an every interval the host would refuse', async () => {
    const { toHostTiming, MIN_EVERY_SECONDS } = await import('../../src/services/schedule-adapter.js')
    // The host's own record decoder refuses everySeconds < 60; accepting 30 here
    // would only move the failure to a wrapped Schedule error after the call.
    expect(MIN_EVERY_SECONDS).toBe(60)
    for (const everySeconds of [1, 30, 59]) {
      expect(() => toHostTiming({ kind: 'every', everySeconds })).toThrow(/整数/)
    }
    expect(toHostTiming({ kind: 'every', everySeconds: 60 })).toEqual({ kind: 'every', every_seconds: 60 })
  })
})


describe('next occurrence and rule comparison', () => {
  it('compares five and six cron fields without losing seconds or day selectors', () => {
    const cron = (expression: string) => ({ kind: 'cron', cron: { expression, time_zone: 'UTC' } })
    expect(sameScheduleTiming(cron('0 9 * * 1-5'), cron('0 0 9 * * 1-5'))).toBe(true)
    expect(sameScheduleTiming(cron('0 9 * * 1-5'), cron('15 0 9 * * 1-5'))).toBe(false)
    expect(sameScheduleTiming(cron('0 9 4 * 1-5'), cron('0 0 9 4 * 1-5'))).toBe(true)
    expect(sameScheduleTiming(cron('0 9 * * 1-5'), cron('0 0 9 4 * 1-5'))).toBe(false)
    expect(sameScheduleTiming(cron('0 9 * * 1-5'), cron('0 0 9 */1 * 1-5'))).toBe(false)
  })

  it('projects a weekday cron in its own time zone and advances an anchored interval', () => {
    const friday = new Date('2026-12-04T02:00:00.000Z')
    expect(describeNextRun({ kind: 'cron', cron: { expression: '0 9 * * 1-5', time_zone: 'Asia/Shanghai' } }, friday))
      .toBe('2026-12-07T01:00:00.000Z')
    expect(describeNextRun({ kind: 'every', every_seconds: 60 }, friday, '2026-12-04T01:58:15.000Z'))
      .toBe('2026-12-04T02:00:15.000Z')
    expect(describeNextRun({ kind: 'every', every_seconds: 60 }, friday)).toBeUndefined()
  })

  it('compares normalized schedules while preserving different weekdays and anchors', () => {
    const start = 'DTSTART;TZID=Asia/Shanghai:20261207T090000'
    const spec = { kind: 'rrule', rrule: start + '\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE' }
    expect(sameScheduleTiming(spec, { kind: 'rrule', rrule: start + '\r\nRRULE:INTERVAL=1;BYDAY=WE,MO;FREQ=WEEKLY' })).toBe(true)
    expect(sameScheduleTiming(spec, { ...spec, rrule: spec.rrule.replace('MO,WE', 'TU,WE') })).toBe(false)
    expect(sameScheduleTiming(spec, { ...spec, rrule: spec.rrule.replace('20261207', '20261208') })).toBe(false)
  })
})

describe('DST transition and UTC recurrence regressions', () => {
  const zone = 'America/New_York'
  const gap = { year: 2026, month: 3, day: 8, hour: 2, minute: 30 }

  it('converts a gap forward without changing the recurring wall clock', () => {
    expect(zonedWallClockToInstant(zone, gap).toISOString()).toBe('2026-03-08T07:30:00.000Z')
    const now = new Date('2026-03-08T05:00:00Z')
    const daily = buildWallClockRrule(zone, 2, 30, undefined, now)
    expect(daily.rrule).toContain('20260309T023000')
    expect(daily.firstOccurrence).toBe('2026-03-09T06:30:00.000Z')
    const weekly = buildWallClockRrule(zone, 2, 30, 0, now)
    expect(weekly.rrule).toContain('20260315T023000')
    expect(weekly.firstOccurrence).toBe('2026-03-15T06:30:00.000Z')
  })

  it('uses the first of the repeated times and does not deliver twice', () => {
    expect(zonedWallClockToInstant(zone, { ...gap, month: 11, day: 1, hour: 1 }).toISOString())
      .toBe('2026-11-01T05:30:00.000Z')
    const afterFirst = new Date('2026-11-01T06:00:00Z')
    expect(buildWallClockRrule(zone, 1, 30, undefined, afterFirst).firstOccurrence)
      .toBe('2026-11-02T06:30:00.000Z')
  })

  it('estimates multiple weekly days in UTC with a two-week interval and seconds', () => {
    const rule = 'DTSTART:20261207T090045Z\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE'
    expect(describeNextRun({ kind: 'rrule', rrule: rule }, new Date('2026-12-07T10:00:00Z')))
      .toBe('2026-12-09T09:00:45.000Z')
    expect(describeNextRun({ kind: 'rrule', rrule: rule }, new Date('2026-12-10T10:00:00Z')))
      .toBe('2026-12-21T09:00:45.000Z')
  })

  it('supports lowercase RRULE, accepts WKST=MO, rejects non-Monday WKST, and advances strictly past now', () => {
    const lower = 'dtstart;tzid=Asia/Shanghai:20261207T090000\nrrule:freq=weekly;byday=mo,we;wkst=mo'
    expect(describeNextRun({ kind: 'rrule', rrule: lower }, new Date('2026-12-07T00:00:00.000Z')))
      .toBe('2026-12-07T01:00:00.000Z')
    // At the exact trigger instant, move to the next strictly future occurrence.
    expect(describeNextRun({ kind: 'rrule', rrule: lower }, new Date('2026-12-07T01:00:00.000Z')))
      .toBe('2026-12-09T01:00:00.000Z')
    const sundayWeek = 'DTSTART;TZID=Asia/Shanghai:20261207T090000\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;WKST=SU'
    expect(describeNextRun({ kind: 'rrule', rrule: sundayWeek }, new Date('2026-12-07T00:00:00.000Z'))).toBeUndefined()
  })
})

import { previewSchedule } from '../../src/services/schedule-adapter.js'
describe('E07 three-occurrence estimates',()=>{
  const timeZone='America/Los_Angeles'
  const spring=new Date('2026-03-08T08:00:00Z')
  it('distinguishes cron gap adjustment from local wall-clock skipping',()=>{
    const cron=previewSchedule({kind:'cron',expression:'30 2 * * *',timeZone},spring,3)
    expect(cron.occurrences.map(x=>x.atUtc)).toEqual(['2026-03-08T10:30:00.000Z','2026-03-09T09:30:00.000Z','2026-03-10T09:30:00.000Z'])
    expect(cron.warnings).toContain('dst_gap_shifted')
    const daily=previewSchedule({kind:'daily',hour:2,minute:30,timeZone},spring,3)
    expect(daily.warnings).toContain('dst_gap_skipped')
    expect(daily.occurrences[0]?.atUtc).toBe('2026-03-09T09:30:00.000Z')
    const weekly=previewSchedule({kind:'rrule',rrule:'DTSTART;TZID=America/Los_Angeles:20260301T023000\nRRULE:FREQ=WEEKLY;BYDAY=SU'},new Date('2026-03-01T18:00:00Z'),3)
    expect(weekly.occurrences.map(x=>x.atUtc)).toEqual(['2026-03-15T09:30:00.000Z','2026-03-22T09:30:00.000Z','2026-03-29T09:30:00.000Z'])
  })
  it('picks the first repeated local time and keeps distinct UTC instants',()=>{
    for(const t of [{kind:'daily',hour:1,minute:30,timeZone},{kind:'cron',expression:'30 1 * * *',timeZone}] as const){
      const result=previewSchedule(t,new Date('2026-11-01T07:00:00Z'),2)
      expect(result.occurrences.map(x=>x.atUtc)).toEqual(['2026-11-01T08:30:00.000Z','2026-11-02T09:30:00.000Z'])
      expect(result.warnings).toContain('dst_fold_first')
    }
  })
  it('preserves old nextRunAt, reasons and one preview clock',()=>{
    const at='2020-01-01T00:00:00.000Z'
    expect(previewSchedule({kind:'at',at},spring,3)).toMatchObject({nextRunAt:at,occurrences:[],unavailableReason:'past_due_at'})
    expect(previewSchedule({kind:'every',everySeconds:60},spring,3).occurrences[2]?.atUtc).toBe('2026-03-08T08:03:00.000Z')
    expect(previewSchedule({kind:'rrule',rrule:'DTSTART:20260301T000000Z\nRRULE:FREQ=MONTHLY'},spring,3)).toMatchObject({unavailableReason:'unsupported_rrule'})
    expect(()=>previewSchedule({kind:'daily',timeZone:'invalid',hour:1,minute:1},spring,3)).toThrow()
  })
})

it('does not warn about a gap earlier in the current day or week', () => {
  for (const [rule, asOf] of [
    ['DTSTART;TZID=America/Los_Angeles:20260301T023000\nRRULE:FREQ=DAILY', '2026-03-08T15:00:00Z'],
    ['DTSTART;TZID=Asia/Jerusalem:20260301T023000\nRRULE:FREQ=WEEKLY;BYDAY=FR,SA', '2026-03-28T10:00:00Z'],
  ] as const) {
    const result = previewSchedule({ kind: 'rrule', rrule: rule }, new Date(asOf), 3)
    expect(result.occurrences).toHaveLength(3)
    expect(result.warnings).not.toContain('dst_gap_skipped')
  }
})
