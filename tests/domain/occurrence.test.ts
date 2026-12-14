import { it, expect } from 'vitest'
import {
  parseInstant,
  compareCanonicalInstant,
  sameCanonicalOccurrence,
  occurrenceIdentity,
} from '../../src/utils/occurrence.js'

it('E01 keeps UTC second and nanoseconds even before the epoch', () => {
  const t = '1969-12-31T23:59:59.999999999Z'
  expect(parseInstant(t)).toEqual({ epochSeconds: -1n, nanos: 999999999 })
  expect(sameCanonicalOccurrence(t, '1970-01-01T07:59:59.999999999+08:00')).toBe(true)
  const base = '1970-01-01T00:00:00'
  const times = ['Z', '.000000001Z', '.1Z'].map(s => parseInstant(base + s)!)
  expect(compareCanonicalInstant(times[0]!, times[1]!)).toBeLessThan(0)
  expect(compareCanonicalInstant(times[1]!, times[2]!)).toBeLessThan(0)
  expect(sameCanonicalOccurrence('2026-11-01T01:30:00-07:00', '2026-11-01T01:30:00-08:00')).toBe(false)
  const id = (...args: [string, string, string]) => occurrenceIdentity(...args, base + 'Z')
  expect(new Set([id('ab', 'c', 'd'), id('a', 'bc', 'd'), id('a', 'b', 'cd')]).size).toBe(3)
  for (const bad of ['2025-02-29T00:00:00Z', base, base + '.0000000000Z', base + '+24:00', '2000-01-01T23:59:60Z'])
    expect(parseInstant(bad)).toBeNull()
})