export type { AttachmentKind } from "@/shared/contracts/documents"

export const SUPPORTED_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const
export type SupportedImageMimeType = (typeof SUPPORTED_IMAGE_MIME_TYPES)[number]
export const UPLOADABLE_IMAGE_EXTENSIONS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".tiff",
  ".tif",
  ".avif",
] as const
export const MAX_RAW_IMAGE_UPLOAD_BYTES = 20 * 1024 * 1024
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024
export const MAX_IMAGE_DIMENSION = 2048
export const MAX_IMAGES_PER_REQUEST = 8
export const MAX_AGGREGATE_IMAGE_BYTES = 16 * 1024 * 1024
export const MAX_IMAGE_PIXELS = 40_000_000

export interface PersistedImageRefBlock {
  type: "image_ref"
  fileId: string
  name: string
  mimeType: SupportedImageMimeType
  storageExt: ".png" | ".jpg" | ".webp"
  width?: number
  height?: number
}
