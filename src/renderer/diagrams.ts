import type { Mermaid } from 'mermaid'

/** A picture of a diagram, or why there is none. */
export type Drawing =
  | { readonly _tag: 'Drawn'; readonly src: string; readonly width: number; readonly height: number }
  | { readonly _tag: 'Failed'; readonly why: string }

const MAX_KEPT = 200
const kept = new Map<string, Drawing>()
const keyOf = (code: string, isDark: boolean) => `${isDark} ${code}`
/** What was drawn before, at once. */
export const drawnBefore = (code: string, isDark: boolean) => kept.get(keyOf(code, isDark)) ?? null

/** Those that tell apart parts, series and branches, as in the terminal. */
const HUES = ['blue', 'green', 'yellow', 'magenta', 'cyan', 'red']

/** Mermaid only takes plain colours, and the browser only works those out for a real element. */
const readTheme = (box: HTMLElement, isDark: boolean) => {
  const probe = box.appendChild(document.createElement('i'))
  const colour = (value: string) => {
    probe.style.color = value
    return getComputedStyle(probe).color
  }
  const [bg, panel, line, text, muted] = ['bg', 'panel', 'line', 'text', 'muted'].map((token) =>
    colour(`var(--${token})`),
  )
  // Faint, so that the usual colour of text can be read on all.
  const hues = HUES.map((hue) => {
    probe.style.color = `color-mix(in srgb, var(--ansi-${hue}) 28%, var(--bg))`
    const [red = 0, green = 0, blue = 0] = (getComputedStyle(probe).color.match(/[\d.]+/g) ?? []).map(Number)
    // Comes as `color(srgb …)`, from 0 to 1.
    return `rgb(${[red, green, blue].map((part) => Math.round(part * 255)).join(', ')})`
  })
  probe.remove()
  const series = Array.from({ length: 12 }, (_, at) => hues[at % hues.length])
  const named = (name: string, colours: ReadonlyArray<string | undefined>, from = 0) =>
    Object.fromEntries(colours.map((colour, at) => [`${name}${at + from}`, colour]))
  return {
    darkMode: isDark,
    useGradient: false,
    dropShadow: 'none',
    gridColor: line,
    fontSize: '14px',
    background: bg,
    mainBkg: panel,
    primaryColor: panel,
    primaryTextColor: text,
    primaryBorderColor: muted,
    secondaryColor: hues[0],
    tertiaryColor: bg,
    tertiaryBorderColor: line,
    lineColor: muted,
    textColor: text,
    titleColor: text,
    edgeLabelBackground: bg,
    clusterBkg: bg,
    clusterBorder: line,
    noteBkgColor: hues[2],
    noteTextColor: text,
    noteBorderColor: line,
    ...named('cScale', series),
    ...named(
      'cScaleLabel',
      series.map(() => text),
    ),
    ...named('pie', series, 1),
    pieStrokeColor: bg,
    pieOuterStrokeColor: line,
    pieSectionTextColor: text,
    pieTitleTextColor: text,
    pieLegendTextColor: text,
    pieOpacity: '1',
    ...named('git', series.slice(0, 8)),
    ...named(
      'gitBranchLabel',
      series.slice(0, 8).map(() => text),
    ),
    commitLabelColor: text,
    commitLabelBackground: bg,
    ...named('fillType', series.slice(0, 8)),
  }
}

/** Agents write these, so what they can set ends at what the picture says. Its looks stay readable in both themes. */
const LOCKED = [
  'secure',
  'securityLevel',
  'startOnLoad',
  'maxTextSize',
  'maxEdges',
  'suppressErrorRendering',
  'dompurifyConfig',
  'htmlLabels',
  'theme',
  'themeCSS',
  'themeVariables',
  'darkMode',
  'fontFamily',
  'altFontFamily',
]

const WEEK = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
/** In days. */
const UNITS: Readonly<Record<string, number>> = { y: 365, M: 30, w: 7, d: 1, h: 1 / 24, m: 1 / 1440, s: 1 / 86_400 }
const MAX_DAYS = 100_000

/** Mermaid takes several of these on one line, also after its settings. */
const statement = (what: string, flags: string) =>
  new RegExp(
    `^(?:.*\\}%%)?[^\\S\\n]*(?:(?:gantt|topAxis|inclusiveEndDates|week(?:day|end)[^\\S\\n]+\\w+)[^\\S\\n]+)*${what}`,
    flags,
  )
const GANTT = statement('gantt\\b', 'm')
const EXCLUDES = statement('excludes\\s+([^#\\n;]+)', 'gim')
const WEEKEND_FRIDAY = statement('weekend\\s+friday\\b', 'im')

/** Days up to an end that is neither a duration nor YYYY-MM-DD, such as `until b`: at most from the first to the last year. */
const daysToOtherEnds = (code: string) => {
  const tasks = [...code.matchAll(/^[^:\n]*:([^#\n;]+)/gm)].map(([, data = '']) => data)
  const others = tasks.filter((data) => !/(?:^|,)\s*(?:\d+(?:\.\d+)?(?:[yMwdhms]|ms)|\d{4}-\d\d-\d\d)\s*$/.test(data))
  const years = tasks.flatMap((data) => data.match(/(?<!\d)\d{4}(?!\d)/g) ?? []).map(Number)
  // An unknown task counts as today.
  const all = [new Date().getFullYear(), ...years]
  const span = all.reduce((a, b) => Math.max(a, b)) - all.reduce((a, b) => Math.min(a, b))
  return others.length * span * 365
}

/**
 * With `excludes`, Mermaid goes through every day of every task, and the window waits for it. With no day left it looks
 * 10,000 days ahead for each: 100 short tasks take seconds.
 */
export const takesTooLong = (code: string) => {
  if (!GANTT.test(code)) return false
  const excluded = [...code.matchAll(EXCLUDES)].flatMap(([, days = '']) => days.toLowerCase().split(/[\s,]+/))
  if (excluded.length === 0) return false
  const weekend = WEEKEND_FRIDAY.test(code) ? ['friday', 'saturday'] : ['saturday', 'sunday']
  const free = WEEK.filter(
    (day) => !excluded.includes(day) && !(excluded.includes('weekends') && weekend.includes(day)),
  )
  const lengths = [...code.matchAll(/[:,]\s*(\d+(?:\.\d+)?)([yMwdhms])\s*(?:[;#]|$)/gm)]
  const days = lengths.reduce((sum, [, many, unit = '']) => sum + Number(many) * (UNITS[unit] ?? 0), 0)
  return free.length === 0 || days + daysToOtherEnds(code) > MAX_DAYS
}

let count = 0
const draw = async (mermaid: Mermaid, code: string, isDark: boolean): Promise<Drawing> => {
  // Out of sight, but laid out: diagrams are measured.
  const box = document.body.appendChild(document.createElement('div'))
  box.inert = true
  box.style.cssText = 'position: fixed; top: 0; left: -10000px; width: 900px; visibility: hidden; contain: strict'
  try {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      secure: LOCKED,
      htmlLabels: false,
      look: 'classic',
      theme: 'base',
      themeVariables: readTheme(box, isDark),
      // A picture has no other fonts than the system's.
      fontFamily: 'system-ui, sans-serif',
      logLevel: 'fatal',
      // A label narrower than the smallest box would not be in its middle.
      flowchart: { minNodeWidth: 0 },
      state: { minNodeWidth: 0 },
    })
    const { svg } = await mermaid.render(`diagram-${count++}`, code, box)
    const drawn = new DOMParser().parseFromString(svg, 'text/html').querySelector('svg')
    const [, , width = 0, height = 0] = (drawn?.getAttribute('viewBox') ?? '').split(/[\s,]+/).map(Number)
    if (!drawn || !(width > 0 && height > 0)) return { _tag: 'Failed', why: 'There is nothing to draw' }
    drawn.setAttribute('width', `${width}`)
    drawn.setAttribute('height', `${height}`)
    // Written as XML, which a picture has to be. As a picture it can neither run nor load anything.
    const xml = new XMLSerializer().serializeToString(drawn)
    return { _tag: 'Drawn', src: `data:image/svg+xml,${encodeURIComponent(xml)}`, width, height }
  } catch (error) {
    const [line = ''] = (error instanceof Error ? error.message : String(error)).split('\n')
    return { _tag: 'Failed', why: line.replace(/[:.\s]+$/, '') || 'It could not be drawn' }
  } finally {
    box.remove()
  }
}

/** One at a time: they share their settings. */
let last: Promise<unknown> = Promise.resolve()
export const drawDiagram = (code: string, isDark: boolean): Promise<Drawing> => {
  const next = last.then(async () => {
    const before = drawnBefore(code, isDark)
    if (before) return before
    if (takesTooLong(code)) return { _tag: 'Failed', why: 'It would take too long' } as const
    // Large, and most chats have no diagram.
    const { default: mermaid } = await import('mermaid')
    const drawing = await draw(mermaid, code, isDark)
    const [oldest] = kept.keys()
    if (kept.size >= MAX_KEPT && oldest !== undefined) kept.delete(oldest)
    kept.set(keyOf(code, isDark), drawing)
    return drawing
  })
  last = next.catch(() => null)
  return next
}
