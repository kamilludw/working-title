export const THEMES = ['system', 'light', 'dark'] as const
export const ZOOMS = [0.8, 0.9, 1, 1.1, 1.25, 1.5] as const

export interface Appearance {
  readonly theme: (typeof THEMES)[number]
  /** 1 is the normal size. The keys for it in the View menu have steps of their own. */
  readonly zoom: number
}
