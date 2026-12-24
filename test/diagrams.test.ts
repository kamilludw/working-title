import { describe, expect, it } from 'vitest'
import { takesTooLong } from '../src/renderer/diagrams.ts'

const gantt = (...lines: ReadonlyArray<string>) => ['gantt', '  dateFormat YYYY-MM-DD', ...lines].join('\n')
const WEEK = 'monday, tuesday, wednesday, thursday, friday'

describe('a Gantt chart that the window would wait for', () => {
  it.each([
    gantt(`  excludes ${WEEK} saturday sunday`, '  includes 2050-01-01', '  A :a, 2026-01-01, 1d'),
    gantt('  excludes Weekends', `  excludes ${WEEK}`, '  A :a, 2026-01-01, 1d'),
    gantt('  weekend friday', '  excludes weekends, sunday monday tuesday wednesday thursday', '  A :2026-01-01, 1d'),
    gantt('  excludes weekends', '  A :a, 2026-01-01, 9999999d'),
    gantt('  excludes 2026-12-25', ...Array.from({ length: 100 }, (_, n) => `  T${n} :after a, 30y`)),
  ])('is not drawn: %s', (code) => expect(takesTooLong(code)).toBe(true))
  it.each([
    gantt('  excludes weekends', '  includes 2026-01-03', ...Array.from({ length: 200 }, (_, n) => `  T${n} :5d`)),
    gantt('  weekend friday', `  excludes weekends, ${WEEK}`, '  A :a, 2026-01-01, 1d'),
    gantt('  title Excludes nothing', '  A :a, 2026-01-01, 9999999d'),
    'flowchart LR\n  A[excludes monday] --> B',
  ])('is drawn: %s', (code) => expect(takesTooLong(code)).toBe(false))
})
