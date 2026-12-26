export const THEMES = ['system', 'light', 'dark'] as const
export const ZOOMS = [0.8, 0.9, 1, 1.1, 1.25, 1.5] as const

/** `by`: a step up or down, or 0 for the normal size. */
export const nextZoom = (zoom: number, by: -1 | 0 | 1) => {
  if (by === 0) return 1
  return (by === 1 ? ZOOMS.find((one) => one > zoom) : ZOOMS.findLast((one) => one < zoom)) ?? zoom
}

/** How low the window can be. Larger text has higher lines, and more of them as the width stays. */
export const smallestHeight = (zoom: number) => Math.round(400 + 530 * Math.max(0, zoom - 1))

export interface Appearance {
  readonly theme: (typeof THEMES)[number]
  /** 1 is the normal size. An older build may have left one that isn't in `ZOOMS`. */
  readonly zoom: number
}
