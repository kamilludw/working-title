import { IMAGE_TYPES, MAX_ADDED, MAX_KEPT, MAX_SIDE } from '../shared/images.ts'

const NOT_USABLE = 'Only PNG, JPEG, GIF and WebP images of up to 10 MB can be added.'
const TYPES: ReadonlyArray<string> = Object.values(IMAGE_TYPES)

const base64Of = async (image: Blob) => {
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(image)
  })
  return url.slice(url.indexOf(',') + 1)
}

/** The image as base64, made smaller when the agents would refuse it. Fails with a message for the user. */
export const readImage = async (file: File) => {
  if (!TYPES.includes(file.type) || file.size > MAX_ADDED) throw new Error(NOT_USABLE)
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error('This image could not be read.')
  })
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height))
  if (scale === 1 && file.size <= MAX_KEPT) return base64Of(file)
  const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('This image could not be made smaller.')
  const draw = () => context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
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
