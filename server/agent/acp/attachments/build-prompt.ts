import fs from "node:fs"
import { getImageAttachmentDiskPath, readImageAttachmentBytes } from "@/server/attachments/attachment-sidecar"
import {
  MAX_AGGREGATE_IMAGE_BYTES,
  MAX_IMAGE_BYTES,
  type SupportedImageMimeType,
} from "@/shared/contracts/attachments"
import type { UploadedFileContext } from "@/shared/contracts/documents"
import { validateImageBatchBudget } from "@/shared/documents/chat-attachment-policy"
import { imageMimeTypeFromBytes } from "@/shared/documents/image-mime"

export type AcpImagePromptBlock = { type: "image"; mimeType: SupportedImageMimeType; data: string }

type ImageEntry = { name: string; path: string; width?: number | null; height?: number | null }

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#13;")
    .replaceAll("\n", "&#10;")
    .replaceAll("\t", "&#9;")
}

export function formatAcpAttachedImagesXml(entries: ReadonlyArray<ImageEntry>): string {
  const lines = entries.map(({ name, path, width, height }) => {
    const dimensions = width && width > 0 && height && height > 0 ? ` dimensions="${width}x${height}"` : ""
    return `  <image name="${escapeXmlAttr(name)}" path="${escapeXmlAttr(path)}"${dimensions} />`
  })
  return ["<attached_images>", ...lines, "</attached_images>"].join("\n")
}

export function buildAcpImagePromptParts(opts: {
  images: ReadonlyArray<
    Pick<UploadedFileContext, "id" | "name" | "storageExt" | "sizeBytes" | "width" | "height">
  >
  supportsImagePrompts: boolean
  modelSupportsImages?: boolean
}): { imageContextText: string | null; imageBlocks: AcpImagePromptBlock[] } {
  if (!opts.images.length) return { imageContextText: null, imageBlocks: [] }

  const entries = opts.images.map(({ id, name, storageExt, width, height }) => {
    if (!storageExt) throw new Error(`Missing storage extension for attached image "${name}".`)
    const path = getImageAttachmentDiskPath(id, storageExt)
    if (!fs.existsSync(path)) throw new Error(`Attached image "${name}" is missing on disk.`)
    return { name, path, width, height }
  })
  const imageContextText = formatAcpAttachedImagesXml(entries)
  const imageBlocks: AcpImagePromptBlock[] = []
  if (opts.supportsImagePrompts !== true || opts.modelSupportsImages === false) {
    return { imageContextText, imageBlocks }
  }

  const budget = validateImageBatchBudget(opts.images)
  // Never hard-block ACP when coalesced steers or large batches exceed inline base64 budgets; fall back to path-only.
  if (!budget.ok) return { imageContextText, imageBlocks: [] }
  let totalBytes = 0
  for (const img of opts.images) {
    const bytes = readImageAttachmentBytes(img.id, img.storageExt)
    if (!bytes) throw new Error(`Could not read attached image "${img.name}".`)
    const mimeType = imageMimeTypeFromBytes(bytes)
    if (!mimeType) throw new Error(`Invalid or unsupported image format for "${img.name}".`)
    if (bytes.byteLength > MAX_IMAGE_BYTES || totalBytes + bytes.byteLength > MAX_AGGREGATE_IMAGE_BYTES) {
      return { imageContextText, imageBlocks: [] }
    }
    totalBytes += bytes.byteLength
    imageBlocks.push({ type: "image", mimeType, data: bytes.toString("base64") })
  }
  return { imageContextText, imageBlocks }
}
