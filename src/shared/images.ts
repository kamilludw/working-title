/** What the user may add, before it is made smaller. */
export const MAX_ADDED = 10 * 1024 * 1024
/** Claude takes 5 MB of base64 for each image. */
export const MAX_KEPT = 3_750_000
/** In pixels. Claude refuses larger ones as soon as a conversation has many images. */
export const MAX_SIDE = 2_000

export const IMAGE_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
} as const
export type ImageExtension = keyof typeof IMAGE_TYPES
export type ImageType = (typeof IMAGE_TYPES)[ImageExtension]
