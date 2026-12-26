import { IMAGE_TYPES, MAX_ADDED, MAX_KEPT, MAX_SIDE } from '../shared/images.ts'

const NOT_USABLE = 'Only PNG, JPEG, GIF and WebP images of up to 10 MB can be added.'
const TYPES: ReadonlyArray<string> = Object.values(IMAGE_TYPES)

/** Whether it can go along as a picture, as far as its name and size tell. */
const isUsable = ({ size, type }: File) => TYPES.includes(type) && size <= MAX_ADDED

/** Others are named by their path, which agents can do more with. What was copied from a page has none. */
export const isPicture = (file: File) =>
  isUsable(file) || (file.type.startsWith('image/') && window.bridge.pathOf(file) === '')

/** A table from a spreadsheet comes with a picture of it. The name of a copied file is no more than that. */
export const isText = (data: DataTransfer) => {
  const text = data.getData('text/plain')
  return text !== '' && ![...data.files].some(({ name }) => text.includes(name))
}

export const HARD_TO_READ = 'Made much smaller: its text may not be readable.'

const base64Of = async (image: Blob) => {
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(image)
  })
  return url.slice(url.indexOf(',') + 1)
}

/** A longer picture than this, by its sides, is a strip: a whole page, or a line of a terminal. No screen is. */
const STRIP = 2.5
const MOST_PARTS = 5
/** In pixels: a line of text at an edge is whole in one of the two parts. */
const OVERLAP = 100
/** Text of a usual size can't be read below this. */
const READABLE = 0.4

/**
 * How large a picture becomes, and the parts that it is cut into, from the top down. Only a tall strip is: made to fit
 * as a whole, its text would be gone.
 */
export const partsOf = (fullWidth: number, fullHeight: number) => {
  const isTall = fullHeight > MAX_SIDE && fullHeight > STRIP * fullWidth
  const most = isTall ? MOST_PARTS * (MAX_SIDE - OVERLAP) + OVERLAP : MAX_SIDE
  const scale = Math.min(1, MAX_SIDE / fullWidth, most / fullHeight)
  const width = Math.max(1, Math.round(fullWidth * scale))
  const height = Math.max(1, Math.round(fullHeight * scale))
  const count = Math.max(1, Math.ceil((height - OVERLAP) / (MAX_SIDE - OVERLAP)))
  const each = Math.ceil((height + (count - 1) * OVERLAP) / count)
  const parts = Array.from({ length: count }, (_, at) => ({
    top: at === 0 ? 0 : Math.floor((at * (height - each)) / (count - 1)),
    height: each,
  }))
  const isStrip = isTall || fullWidth > STRIP * fullHeight
  return { width, height, parts, isHardToRead: isStrip && scale < READABLE }
}

/**
 * The image as base64, made smaller or cut into parts when the agents would refuse it. Fails with a message for the
 * user.
 */
export const readImage = async (file: File) => {
  if (!isUsable(file)) throw new Error(NOT_USABLE)
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error('This image could not be read.')
  })
  const { height, isHardToRead, parts, width } = partsOf(bitmap.width, bitmap.height)
  if (width === bitmap.width && height === bitmap.height && parts.length === 1 && file.size <= MAX_KEPT)
    return { parts: [await base64Of(file)], isHardToRead }
  const read = async (part: (typeof parts)[number]) => {
    const canvas = new OffscreenCanvas(width, part.height)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('This image could not be made smaller.')
    const draw = () => context.drawImage(bitmap, 0, -part.top, width, height)
    draw()
    // Screenshots stay sharp as PNG. Photos would only get larger.
    if (file.type !== IMAGE_TYPES.jpg) {
      const png = await canvas.convertToBlob({ type: IMAGE_TYPES.png })
      if (png.size <= MAX_KEPT) return base64Of(png)
    }
    // What was transparent would turn black.
    context.fillStyle = 'white'
    context.fillRect(0, 0, canvas.width, canvas.height)
    draw()
    return base64Of(await canvas.convertToBlob({ type: IMAGE_TYPES.jpg, quality: 0.85 }))
  }
  return { parts: await Promise.all(parts.map(read)), isHardToRead }
}
