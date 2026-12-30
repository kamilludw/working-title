import type { ComponentProps } from 'react'
import type { SearchOptions } from '../shared/rpc/files.ts'
import { once } from './once.ts'

/** Every icon in the app, except the agents' logos in `ProviderIcon`. Lines on a 16 × 16 grid. */
const PATHS = {
  /** Down onto something. */
  apply: 'M8 2v8M5 7l3 3 3-3M3 13.5h10',
  archive: 'M2 3h12v3H2zM3 6v7h10V6M6.3 8.7h3.4',
  arrowDown: 'M8 3v10M4 9l4 4 4-4',
  arrowUp: 'M8 13V3M4 7l4-4 4 4',
  arrowLeft: 'M13 8H3M7 4L3 8l4 4',
  arrowRight: 'M3 8h10M9 4l4 4-4 4',
  bookmark: 'M4.5 2.5h7v11L8 10.6l-3.5 2.9z',
  branch:
    'M5 5.7v4.6M5 2.3a1.7 1.7 0 100 3.4 1.7 1.7 0 000-3.4zM5 10.3a1.7 1.7 0 100 3.4 1.7 1.7 0 000-3.4zM11 3.3a1.7 1.7 0 100 3.4 1.7 1.7 0 000-3.4zM11 6.7c0 2.4-2 2.7-3.6 3-1 .2-1.6.4-2 .9',
  /** Aa */
  case: 'M1.5 12L4.5 4l3 8M2.5 9.5h4M14 7.4V12M14 9.7a2.2 2.2 0 10-4.4 0 2.2 2.2 0 004.4 0z',
  /** Bars. */
  chart: 'M2.5 13.5h11M4.5 11V8M8 11V3.5M11.5 11V6',
  chat: 'M2 3h12v8.5H7.5L4.5 14v-2.5H2z',
  check: 'M3 8.5l3.2 3.2L13 4.8',
  /** Lines, with who wrote them on the left. */
  blame: 'M3.5 3.2a1.3 1.3 0 100 2.6 1.3 1.3 0 000-2.6zM1.5 11.5V10a2 2 0 014 0v1.5M8.5 4.5h6M8.5 8h6M8.5 11.5h6',
  bell: 'M4 11.5V7a4 4 0 018 0v4.5l1 1H3zM6.8 14.3h2.4',
  alert: 'M8 1.8a6.2 6.2 0 100 12.4A6.2 6.2 0 008 1.8zM8 4.8v3.8M8 11v.1',
  /** Points right. Turn it with `rotate-90` for down. */
  chevron: 'M6 3.5L10.5 8 6 12.5',
  circle: 'M8 4.5a3.5 3.5 0 100 7 3.5 3.5 0 000-7z',
  close: 'M4 4l8 8M12 4l-8 8',
  /** Half filled in. */
  contrast: 'M8 2a6 6 0 100 12A6 6 0 008 2zM8 2v12M10 2.4v11.2M12 3.5v9',
  /** </> */
  code: 'M5 4.5L1.5 8 5 11.5M11 4.5L14.5 8 11 11.5M9.2 3L6.8 13',
  /** Side by side. */
  columns: 'M2 3h12v10H2zM8 3v10',
  /** A dot on a line. */
  commit: 'M8 5.3a2.7 2.7 0 100 5.4 2.7 2.7 0 000-5.4zM1.5 8h3.8M10.7 8h3.8',
  copy: 'M6 5.5h7.5v8H6zM10 5.5v-3H2.5v8H6',
  diff: 'M8 2v8M4 6h8M4 13.5h8',
  dot: 'M8 5a3 3 0 100 6 3 3 0 000-6z',
  /** A spark: an agent writes. */
  draft: 'M7 2.5l1.4 4.1L12.5 8 8.4 9.4 7 13.5 5.6 9.4 1.5 8l4.1-1.4zM13 2v3M11.5 3.5h3',
  expand: 'M9.5 2.5h4v4M13.5 2.5L9 7M6.5 13.5h-4v-4M2.5 13.5L7 9',
  eye: 'M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 6a2 2 0 100 4 2 2 0 000-4z',
  external: 'M9.5 2.5h4v4M13.5 2.5L7.5 8.5M11.5 9.5v4h-9v-9h4',
  files: 'M9 1.8H3.5v12.4h9V5.3zM9 1.8v3.5h3.5',
  folder: 'M2 12.5v-9h4.2l1.6 1.8H14v7.2z',
  gear: 'M8 5.8a2.2 2.2 0 100 4.4 2.2 2.2 0 000-4.4zM8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6L5 5M11 11l1.4 1.4M12.4 3.6L11 5M5 11l-1.4 1.4',
  history: 'M8 1.8a6.2 6.2 0 100 12.4A6.2 6.2 0 008 1.8zM8 4.5V8l2.5 1.7',
  globe:
    'M8 1.8a6.2 6.2 0 100 12.4A6.2 6.2 0 008 1.8zM1.8 8h12.4M8 1.8c2 1.8 2.8 3.9 2.8 6.2S10 12.4 8 14.2C6 12.4 5.2 10.3 5.2 8S6 3.6 8 1.8z',
  image: 'M2 3h12v10H2zM2.5 11.5L6 8l2.5 2.5L10.5 8.5l3 3M10.5 6h.01',
  keyboard: 'M1.5 4h13v8.5h-13zM4 6.7h.01M6.7 6.7h.01M9.3 6.7h.01M12 6.7h.01M5 9.8h6',
  laptop: 'M3.5 3.5h9V10h-9zM1.8 12.5h12.4',
  /** `pullRequest`, with a check for where it goes. */
  merged:
    'M4.5 5.7v4.6M4.5 2.3a1.7 1.7 0 100 3.4 1.7 1.7 0 000-3.4zM4.5 10.3a1.7 1.7 0 100 3.4 1.7 1.7 0 000-3.4zM11.5 8.6V6a2 2 0 00-2-2H7.8M9.3 2.3L7.6 4l1.7 1.7M8.6 12l2 2 3.8-4.2',
  minus: 'M3 8h10',
  /** Three dots. */
  more: 'M3 8a.5.5 0 1 0 1 0a.5.5 0 1 0-1 0M7.5 8a.5.5 0 1 0 1 0a.5.5 0 1 0-1 0M12 8a.5.5 0 1 0 1 0a.5.5 0 1 0-1 0',
  /** Headings, some further in than others. */
  outline: 'M2.5 3.5h9M5.5 6.5h8M5.5 9.5h6M2.5 12.5h9',
  /** A list with a mark at each line. */
  overview: 'M2.5 4h.1M5.5 4h8M2.5 8h.1M5.5 8h8M2.5 12h.1M5.5 12h8',
  pencil: 'M10.8 2.7l2.5 2.5-7.8 7.8-3.2.7.7-3.2zM9.2 4.3l2.5 2.5',
  /** A heartbeat. */
  pulse: 'M1.5 8.5h3l2-5 3 9 2-4h3',
  play: 'M5 3v10l8-5z',
  fork: 'M4.5 5.5v5M4.5 5.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM4.5 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM11.5 5.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM11.5 5.5c0 3-7 2-7 5',
  pin: 'M5 2h6M6.3 2v4.3L4.2 9h7.6L9.7 6.3V2M8 9v5',
  plus: 'M8 3v10M3 8h10',
  pullRequest:
    'M4.5 5.7v4.6M4.5 2.3a1.7 1.7 0 100 3.4 1.7 1.7 0 000-3.4zM4.5 10.3a1.7 1.7 0 100 3.4 1.7 1.7 0 000-3.4zM11.5 10.3a1.7 1.7 0 100 3.4 1.7 1.7 0 000-3.4zM11.5 10.3V6a2 2 0 00-2-2H7.8M9.3 2.3L7.6 4l1.7 1.7',
  /** .* */
  regex: 'M3.5 12h.01M10 3.5v7M7 5.2l6 3.6M13 5.2L7 8.8',
  search: 'M7 2.5a4.5 4.5 0 100 9 4.5 4.5 0 000-9zM10.3 10.3l3.2 3.2',
  refresh: 'M13 8a5 5 0 11-1.5-3.6M13.2 1.9v2.9h-2.9',
  /** One for the other. */
  replace: 'M3 5h9.5M10 2.5L12.5 5 10 7.5M13 11H3.5M6 8.5L3.5 11 6 13.5',
  /** A bubble with a check in it. */
  review: 'M2 3h12v8.5H7.5L4.5 14v-2.5H2zM5.5 7.2l1.8 1.8 3.2-3.4',
  retry: 'M13 8a5 5 0 11-1.5-3.6L13.2 6M13.2 2.5V6H9.7',
  shield: 'M8 1.8l5 1.9v3.8c0 3.2-2 5.5-5 6.7-3-1.2-5-3.5-5-6.7V3.7zM5.8 7.9l1.6 1.6 2.9-3.1',
  stop: 'M4.5 4.5h7v7h-7z',
  shrink: 'M13.5 6.5h-4v-4M9.5 6.5L14 2M2.5 9.5h4v4M6.5 9.5L2 14',
  /** Braces. */
  symbol:
    'M6 2.5c-1.6 0-2 .6-2 2v1.7C4 7.4 3.5 8 2.5 8c1 0 1.5.6 1.5 1.8v1.7c0 1.4.4 2 2 2M10 2.5c1.6 0 2 .6 2 2v1.7c0 1.2.5 1.8 1.5 1.8-1 0-1.5.6-1.5 1.8v1.7c0 1.4-.4 2-2 2',
  table: 'M2 3h12v10H2zM2 6.3h12M2 9.6h12M6.2 3v10',
  terminal: 'M2 3h12v10H2zM4.5 6l2 2-2 2M8.5 10h3',
  /** Out of a box. */
  unarchive: 'M5 6.5H2.5v7h11v-7H11M8 10.5v-8M5.5 5L8 2.5 10.5 5',
  trash: 'M2.5 4h11M6 4V2.5h4V4M4 4l.6 9.5h6.8L12 4M6.6 6.8v4M9.4 6.8v4',
  /** Lines, some further in than others. */
  tree: 'M2.5 3.5h7M5.5 8h8M5.5 12.5h8M2.5 3.5v9M2.5 8h3M2.5 12.5h3',
  /** ab, underlined from end to end. */
  word: 'M6.4 4.4v4.8M6.4 6.8a2 2 0 10-4 0 2 2 0 004 0zM9.6 2.4v6.8M9.6 6.8a2 2 0 104 0 2 2 0 00-4 0zM1.8 11.5v2h12.4v-2',
  undo: 'M5.5 3L2.5 6l3 3M2.5 6H10a3.8 3.8 0 010 7.6H6',
}
export type IconName = keyof typeof PATHS
/** How a search can be narrowed, in files and in the editor. */
export const SEARCH_SWITCHES: ReadonlyArray<readonly [keyof SearchOptions, IconName, string]> = [
  ['matchCase', 'case', 'Match case'],
  ['wholeWord', 'word', 'Whole word'],
  ['regex', 'regex', 'Regular expression'],
]

const LINES = { fill: 'none', stroke: 'currentColor', 'stroke-width': '1.3', 'stroke-linecap': 'round' }
/** For what isn't drawn by React, such as the editor's gutter. */
export const drawIcon = (name: IconName) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  const attributes = { ...LINES, 'stroke-linejoin': 'round', viewBox: '0 0 16 16', 'aria-hidden': 'true' }
  for (const [key, value] of Object.entries(attributes)) svg.setAttribute(key, value)
  path.setAttribute('d', PATHS[name])
  svg.append(path)
  return svg
}

export const Icon = ({ className = '', name }: { readonly name: IconName; readonly className?: string }) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 16 16"
    className={`size-3.5 shrink-0 ${className}`}
    fill="none"
    stroke="currentColor"
    strokeWidth="1.3"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d={PATHS[name]} />
  </svg>
)

export const buttonLook = (icon: IconName) =>
  `shrink-0 rounded p-1.5 text-muted disabled:pointer-events-none disabled:opacity-40 aria-disabled:opacity-40 aria-disabled:transition-opacity aria-disabled:delay-300 aria-pressed:bg-line aria-pressed:text-text ${icon === 'trash' ? 'hover:text-bad' : 'hover:text-text'}`

export const IconButton = ({
  icon,
  label,
  filled = false,
  iconClass = '',
  pending = false,
  className = '',
  onClick,
  ...button
}: {
  readonly icon: IconName
  readonly label: string
  readonly filled?: boolean
  /** For a colour of the icon's own, also while it is pressed. */
  readonly iconClass?: string | undefined
  /** While it does what it was pressed for. It keeps the focus, and only looks so after a moment, or it would flicker. */
  readonly pending?: boolean
} & Omit<ComponentProps<'button'>, 'children'>) => (
  <button
    type="button"
    aria-label={label}
    aria-disabled={pending || undefined}
    className={`${buttonLook(icon)} ${className}`}
    // In a list, the next one's bin takes its place.
    onClick={pending ? undefined : icon === 'trash' ? once(onClick) : onClick}
    {...button}
  >
    <Icon name={icon} className={filled ? 'fill-current' : iconClass} />
  </button>
)
