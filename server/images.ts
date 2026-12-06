import { createHash } from 'node:crypto'
import sharp from 'sharp'
import type { PreparedImage } from './storage.ts'

export class InputError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}
export const fileLimit = 10 * 1024 * 1024
export const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
export async function uploaded(file: File, label: string) {
  if (file.size > fileLimit) throw new InputError(413, 'IMAGE_TOO_LARGE', label + '超过 10 MiB，请缩小后上传。')
  if (/hei[cf]/i.test(file.type) || /\.hei[cf]$/i.test(file.name)) {
    throw new InputError(415, 'HEIC', label + '为 HEIC 格式，请导出为 JPG 或 PNG 后上传。')
  }
  return prepare(Buffer.from(await file.arrayBuffer()), label, file.type, file.name)
}
export async function prepare(data: Buffer, label: string, declared = '', name = ''): Promise<PreparedImage> {
  try {
    const pipeline = sharp(data, { limitInputPixels: 24_000_000, failOn: 'warning' })
    const meta = await pipeline.metadata()
    if (meta.format === 'heif') throw new InputError(415, 'HEIC', label + '请导出为 JPG 或 PNG 后上传。')
    const mime = 'image/' + meta.format
    const ext = /\.([^.]+)$/.exec(name)?.[1].toLowerCase().replace(/^(jpg|jpe|jfif)$/, 'jpeg')
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime) || (ext && ext !== meta.format) ||
        (declared && declared !== 'application/octet-stream' && declared !== mime)) {
      throw new InputError(415, 'IMAGE_FORMAT', label + '格式不符，请选择 JPG、PNG 或 WebP 图片。')
    }
    if ((meta.pages || 1) > 1) throw new InputError(422, 'IMAGE_ANIMATED', label + '请使用单张静态图片。')
    const out = await pipeline.rotate().resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#fff' }).jpeg({ quality: 92 }).toBuffer({ resolveWithObject: true })
    return { data: out.data, width: out.info.width, height: out.info.height, digest: hash(out.data) }
  } catch (error) {
    if (error instanceof InputError) throw error
    throw new InputError(422, 'IMAGE_INVALID', label + '无法读取或超过 2400 万像素，请更换图片。')
  }
}
