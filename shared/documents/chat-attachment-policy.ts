import {
  type AttachmentKind,
  MAX_AGGREGATE_IMAGE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_REQUEST,
  UPLOADABLE_IMAGE_EXTENSIONS,
} from "@/shared/contracts/attachments"
import {
  ACCEPTED_ATTACHMENT_TYPES,
  SUPPORTED_DOC_EXTENSIONS,
  getDocumentExtension,
  isSupportedDocumentFilename,
} from "./supported-formats"
import { isSvgUpload } from "./image-mime"

export function isSupportedImageFilename(filename: string): boolean {
  const ext = getDocumentExtension(filename)
  return UPLOADABLE_IMAGE_EXTENSIONS.some((value) => value === ext)
}

export function isSupportedChatAttachmentFile(
  file: { name: string; type?: string },
  opts?: { allowImages?: boolean }
): boolean {
  return (
    isSupportedDocumentFilename(file.name) ||
    (opts?.allowImages !== false &&
      isSupportedImageFilename(file.name) &&
      !isSvgUpload({ name: file.name, mimeType: file.type }))
  )
}

export function getAcceptedChatAttachmentTypes(opts: { allowImages: boolean }): string {
  return opts.allowImages
    ? [...SUPPORTED_DOC_EXTENSIONS, ...UPLOADABLE_IMAGE_EXTENSIONS].join(",")
    : ACCEPTED_ATTACHMENT_TYPES
}

export function isImageAttachment(file: { kind?: AttachmentKind; mimeType?: string }): boolean {
  if (file.kind !== undefined) return file.kind === "image"
  return Boolean(file.mimeType?.startsWith("image/") && !file.mimeType.toLowerCase().startsWith("image/svg"))
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  return kb < 1024 ? `${Number(kb.toFixed(1))} KB` : `${Number((kb / 1024).toFixed(1))} MB`
}

export function validateImageBatchBudget(
  images: ReadonlyArray<{ sizeBytes?: number; name?: string }>
): { ok: true; totalBytes: number } | { ok: false; error: string } {
  if (images.length > MAX_IMAGES_PER_REQUEST)
    return { ok: false, error: `Attach at most ${MAX_IMAGES_PER_REQUEST} images per request.` }
  let totalBytes = 0
  for (const image of images) {
    const size = image.sizeBytes ?? 0
    if (!Number.isSafeInteger(size) || size < 0) return { ok: false, error: "Invalid image size." }
    if (size > MAX_IMAGE_BYTES)
      return {
        ok: false,
        error: `${image.name || "Image"} exceeds the ${formatAttachmentSize(MAX_IMAGE_BYTES)} image limit.`,
      }
    totalBytes += size
  }
  if (totalBytes > MAX_AGGREGATE_IMAGE_BYTES)
    return {
      ok: false,
      error: `Combined image size exceeds ${formatAttachmentSize(MAX_AGGREGATE_IMAGE_BYTES)}.`,
    }
  return { ok: true, totalBytes }
}
