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
    gantt('  excludes 2026-12-25', '  B :b, 9999-01-01, 1d', '  A :a, 0100-01-01, until b'),
    gantt('  excludes 2026-12-25', '  A :a, 0100-01-01, until unknown'),
    'gantt\n  dateFormat DD/MM/YYYY\n  excludes weekends\n  A :a, 01/01/2026, 01/01/9999',
    `gantt excludes weekends ${WEEK}\n  includes 2050-01-01\n  A :a, 2026-01-01, 1d`,
    `%%{init: {}}%% gantt topAxis excludes weekends ${WEEK}\n  A :a, 2026-01-01, 1d`,
  ])('is not drawn: %s', (code) => expect(takesTooLong(code)).toBe(true))
  it.each([
    gantt('  excludes weekends', '  includes 2026-01-03', ...Array.from({ length: 200 }, (_, n) => `  T${n} :5d`)),
    gantt('  weekend friday', `  excludes weekends, ${WEEK}`, '  A :a, 2026-01-01, 1d'),
    gantt(
      '  excludes weekends',
      '  B :b, 2027-01-01, 1d',
      ...Array.from({ length: 100 }, (_, n) => `  Port 8080 :t${n}, 2026-01-01, until b`),
    ),
    gantt('  excludes weekends', '  A :a, 0100-01-01, 9999-01-01'),
    gantt('  title Excludes nothing', '  A :a, 2026-01-01, 9999999d'),
    'flowchart LR\n  A[excludes monday] --> B',
  ])('is drawn: %s', (code) => expect(takesTooLong(code)).toBe(false))
})
