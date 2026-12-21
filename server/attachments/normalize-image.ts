import { createHash } from "node:crypto"
import sharp from "sharp"
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_RAW_IMAGE_UPLOAD_BYTES,
  type SupportedImageMimeType,
} from "@/shared/contracts/attachments"
import { imageMimeTypeFromBytes, isSvgUpload } from "@/shared/documents/image-mime"

export class ImageValidationError extends Error {
  constructor(
    readonly status: 413 | 422,
    message: string
  ) {
    super(message)
    this.name = "ImageValidationError"
  }
}

export function isImageValidationError(err: unknown): err is ImageValidationError {
  return err instanceof ImageValidationError
}

export interface NormalizedImage {
  buffer: Buffer
  mimeType: SupportedImageMimeType
  extension: ".png" | ".jpg" | ".webp"
  width: number
  height: number
  sizeBytes: number
  contentHash: string
}

const INVALID_IMAGE = "Unsupported or corrupted image file."
const PNG_FALLBACK_BYTES = 3.5 * 1024 * 1024

export async function normalizeUploadedImage(
  rawBuffer: Buffer,
  filename: string,
  declaredMimeType?: string
): Promise<NormalizedImage> {
  if (isSvgUpload({ name: filename, mimeType: declaredMimeType }))
    throw new ImageValidationError(422, "Upload SVG files as documents.")
  if (!rawBuffer.byteLength) throw new ImageValidationError(422, "Empty image file.")
  if (rawBuffer.byteLength > MAX_RAW_IMAGE_UPLOAD_BYTES)
    throw new ImageValidationError(413, "Image exceeds the 20 MB upload limit.")

  const options = { limitInputPixels: MAX_IMAGE_PIXELS, animated: false }
  try {
    const meta = await sharp(rawBuffer, options).metadata()
    // Sharp identifies AVIF as HEIF with AV1 compression.
    const format = meta.format === "heif" && meta.compression === "av1" ? "avif" : meta.format
    if (!["png", "jpeg", "webp", "gif", "tiff", "avif"].includes(format))
      throw new ImageValidationError(422, INVALID_IMAGE)
    const pipeline = () =>
      sharp(rawBuffer, options).rotate().resize({
        width: MAX_IMAGE_DIMENSION,
        height: MAX_IMAGE_DIMENSION,
        fit: "inside",
        withoutEnlargement: true,
      })
    const useWebp = format === "webp" || (format !== "jpeg" && meta.hasAlpha)
    const encodeLossy = (quality: number) =>
      (useWebp ? pipeline().webp({ quality }) : pipeline().jpeg({ quality, mozjpeg: true })).toBuffer({
        resolveWithObject: true,
      })
    const preferPng =
      format === "png" || format === "gif" || ((format === "tiff" || format === "avif") && meta.hasAlpha)
    let output = preferPng
      ? await pipeline().png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true })
      : await encodeLossy(85)
    if (preferPng && output.data.byteLength > PNG_FALLBACK_BYTES) output = await encodeLossy(85)
    if (output.data.byteLength > MAX_IMAGE_BYTES) output = await encodeLossy(72)
    const { data: buffer, info } = output
    if (buffer.byteLength > MAX_IMAGE_BYTES)
      throw new ImageValidationError(413, "Normalized image exceeds 4 MB.")
    const mimeType = imageMimeTypeFromBytes(buffer)
    if (!mimeType) throw new ImageValidationError(422, INVALID_IMAGE)
    return {
      buffer,
      mimeType,
      extension: mimeType === "image/jpeg" ? ".jpg" : mimeType === "image/png" ? ".png" : ".webp",
      width: info.width,
      height: info.height,
      sizeBytes: buffer.byteLength,
      contentHash: createHash("sha256").update(buffer).digest("hex"),
    }
  } catch (err) {
    if (isImageValidationError(err)) throw err
    throw new ImageValidationError(422, INVALID_IMAGE)
  }
}
