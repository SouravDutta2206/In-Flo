import type { ImageContent, Message as PiMessage, TextContent } from "@earendil-works/pi-ai"
import { readImageAttachmentBytes } from "@/server/attachments/attachment-sidecar"
import { getChatAttachmentMeta } from "@/server/db"
import {
  buildPiModelAsync,
  findPiCatalogModel,
  hasSyncedLiveModelInputModalities,
} from "@/server/llm/adapters/pi-adapter"
import { listAllAvailableModels } from "@/server/llm/catalog/models-catalog"
import { lookupModelsDevEntrySync } from "@/server/llm/catalog/models-dev"
import {
  MAX_AGGREGATE_IMAGE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_REQUEST,
  SUPPORTED_IMAGE_MIME_TYPES,
  type SupportedImageMimeType,
} from "@/shared/contracts/attachments"
import type { MessagePart } from "@/shared/contracts/chat/messages"
import type { UploadedFileContext } from "@/shared/contracts/documents"
import type { WorkspaceSpace } from "@/shared/contracts/projects"
import { formatAttachmentSize, validateImageBatchBudget } from "@/shared/documents/chat-attachment-policy"
import { imageMimeTypeFromBytes } from "@/shared/documents/image-mime"

export class BuiltinAttachmentValidationError extends Error {
  readonly status = 422 as const
}

export function isBuiltinAttachmentValidationError(err: unknown): err is BuiltinAttachmentValidationError {
  return err instanceof BuiltinAttachmentValidationError
}

export const MAX_REHYDRATED_IMAGE_TURNS = 5

export interface PersistedImageRefBlock {
  type: "image_ref"
  fileId: string
  name: string
  mimeType: SupportedImageMimeType
  storageExt: ".png" | ".jpg" | ".webp"
  width?: number
  height?: number
}

function isImageStorageExt(ext: unknown): ext is PersistedImageRefBlock["storageExt"] {
  return ext === ".png" || ext === ".jpg" || ext === ".webp"
}

function isImageMimeType(value: unknown): value is SupportedImageMimeType {
  return SUPPORTED_IMAGE_MIME_TYPES.some((mime) => mime === value)
}

export function isPersistedImageRefBlock(block: unknown): block is PersistedImageRefBlock {
  if (!block || typeof block !== "object") return false
  const ref = block as Partial<PersistedImageRefBlock>
  return (
    ref.type === "image_ref" &&
    typeof ref.fileId === "string" &&
    !!ref.fileId &&
    typeof ref.name === "string" &&
    isImageStorageExt(ref.storageExt) &&
    isImageMimeType(ref.mimeType) &&
    (ref.width === undefined || Number.isSafeInteger(ref.width)) &&
    (ref.height === undefined || Number.isSafeInteger(ref.height))
  )
}

type ImageLabel = Pick<UploadedFileContext, "name" | "width" | "height"> & {
  id?: string
  fileId?: string
}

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

function imageLabel({ name, width, height }: ImageLabel): string {
  return width && height ? `${name} (${width}x${height})` : name
}

export function formatImageOmittedPlaceholder(ref: ImageLabel, opts?: { canViewImage?: boolean }): string {
  const fileId = ref.fileId ?? ref.id
  const metaParts: string[] = []
  if (ref.width && ref.height) metaParts.push(`${ref.width}x${ref.height}`)
  if (fileId) metaParts.push(`id: ${fileId}`)
  const suffix = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : ""
  const hint = opts?.canViewImage && fileId ? "; call view_image with this id to inspect" : ""
  return `[Attached image: ${ref.name}${suffix} — omitted${hint}]`
}

export function formatImageCompactionPlaceholder(ref: ImageLabel): string {
  return `[Attached image: ${imageLabel(ref)}]`
}

export function formatAttachedImagesXml(
  images: ReadonlyArray<Pick<UploadedFileContext, "id" | "name" | "width" | "height">>
): string {
  const lines = images.map(({ id, name, width, height }) => {
    const dimensions = width && width > 0 && height && height > 0 ? ` dimensions="${width}x${height}"` : ""
    return `  <image id="${escapeXmlAttr(id)}" name="${escapeXmlAttr(name)}"${dimensions} />`
  })
  return ["<attached_images>", ...lines, "</attached_images>"].join("\n")
}

export async function doesBuiltinModelSupportImages(provider: string, modelId: string): Promise<boolean> {
  const { model } = await buildPiModelAsync(provider, modelId)
  if (model.input?.includes("image")) return true
  const normProvider = provider.trim().toLowerCase()
  if (
    normProvider === "openrouter" &&
    !hasSyncedLiveModelInputModalities() &&
    !findPiCatalogModel(normProvider, modelId) &&
    !lookupModelsDevEntrySync(normProvider, modelId)
  ) {
    await listAllAvailableModels().catch(() => [])
    const refreshed = await buildPiModelAsync(provider, modelId)
    return Boolean(refreshed.model.input?.includes("image"))
  }
  return false
}

export async function validateBuiltinImageAttachments(opts: {
  provider: string
  modelId: string
  space: WorkspaceSpace
  deepResearch?: boolean
  images: ReadonlyArray<UploadedFileContext>
}): Promise<void> {
  if (!opts.images.length) return
  if (opts.deepResearch && opts.space === "chat") {
    throw new BuiltinAttachmentValidationError(
      "Image attachments are not supported during Deep Research. Turn off Deep Research or remove the image."
    )
  }
  if (!(await doesBuiltinModelSupportImages(opts.provider, opts.modelId))) {
    throw new BuiltinAttachmentValidationError(
      "This model doesn't support images (or its capabilities are unknown). Switch to a vision-capable model or remove the image."
    )
  }
  const result = validateImageBatchBudget(opts.images)
  if (!result.ok) throw new BuiltinAttachmentValidationError(result.error)
}

export function checkBuiltinImageBudget(count: number, bytes: number): void {
  if (count > MAX_IMAGES_PER_REQUEST) {
    throw new BuiltinAttachmentValidationError(`Attach at most ${MAX_IMAGES_PER_REQUEST} images per request.`)
  }
  if (bytes > MAX_AGGREGATE_IMAGE_BYTES) {
    throw new BuiltinAttachmentValidationError(
      `Combined image size exceeds ${formatAttachmentSize(MAX_AGGREGATE_IMAGE_BYTES)}.`
    )
  }
}

export function buildBuiltinImageBlocks(
  images: ReadonlyArray<UploadedFileContext>,
  budget: { existingCount?: number; existingBytes?: number } = {}
): { imageBlocks: ImageContent[]; imageRefs: PersistedImageRefBlock[]; totalBytes: number } {
  const imageBlocks: ImageContent[] = []
  const imageRefs: PersistedImageRefBlock[] = []
  let totalBytes = 0
  const count = (budget.existingCount ?? 0) + images.length
  const existingBytes = budget.existingBytes ?? 0
  checkBuiltinImageBudget(count, existingBytes)
  for (const { id, name, storageExt, width, height } of images) {
    if (!isImageStorageExt(storageExt))
      throw new BuiltinAttachmentValidationError(`Invalid image storage for ${name}.`)
    const bytes = readImageAttachmentBytes(id, storageExt)
    if (!bytes) throw new BuiltinAttachmentValidationError(`Missing image attachment: ${name}.`)
    const mimeType = imageMimeTypeFromBytes(bytes)
    if (!mimeType) throw new BuiltinAttachmentValidationError(`Invalid image attachment: ${name}.`)
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new BuiltinAttachmentValidationError(
        `${name} exceeds the ${formatAttachmentSize(MAX_IMAGE_BYTES)} image limit.`
      )
    }
    totalBytes += bytes.byteLength
    checkBuiltinImageBudget(count, existingBytes + totalBytes)
    imageBlocks.push({ type: "image", mimeType, data: bytes.toString("base64") })
    imageRefs.push({ type: "image_ref", fileId: id, name, mimeType, storageExt, width, height })
  }
  return { imageBlocks, imageRefs, totalBytes }
}

const omittedImage = { type: "text", text: "[Attached image — omitted]" } as const
const omittedToolImage = { type: "text", text: "[1 tool image omitted from persisted history]" } as const

export function hydrateBuiltinTranscriptImages(opts: {
  canonicalMessages: PiMessage[]
  modelSupportsImages: boolean
  currentTurnImageCount: number
  currentTurnImageBytes: number
}): { providerMessages: PiMessage[]; hydratedImageCount: number; hydratedImageBytes: number } {
  const providerMessages = opts.canonicalMessages.slice()
  let remainingCount = Math.max(0, MAX_IMAGES_PER_REQUEST - opts.currentTurnImageCount)
  let remainingBytes = Math.max(0, MAX_AGGREGATE_IMAGE_BYTES - opts.currentTurnImageBytes)
  let userTurnsSeen = 0
  let hydratedImageCount = 0
  let hydratedImageBytes = 0
  for (let i = providerMessages.length - 1; i >= 0; i--) {
    const msg = providerMessages[i]
    if (msg.role !== "user") continue
    userTurnsSeen++
    if (!Array.isArray(msg.content)) continue
    const content = msg.content.map((block: TextContent | ImageContent | PersistedImageRefBlock) => {
      if (block.type === "text") return block
      if (!isPersistedImageRefBlock(block)) return omittedImage
      let unreadableOnDisk = false
      if (
        opts.modelSupportsImages &&
        userTurnsSeen <= MAX_REHYDRATED_IMAGE_TURNS &&
        remainingCount > 0 &&
        remainingBytes > 0
      ) {
        const bytes = readImageAttachmentBytes(block.fileId, block.storageExt)
        const mimeType = bytes ? imageMimeTypeFromBytes(bytes) : null
        if (!bytes || !mimeType) {
          unreadableOnDisk = true
        } else if (bytes.byteLength <= MAX_IMAGE_BYTES && bytes.byteLength <= remainingBytes) {
          remainingCount--
          remainingBytes -= bytes.byteLength
          hydratedImageCount++
          hydratedImageBytes += bytes.byteLength
          return { type: "image" as const, mimeType, data: bytes.toString("base64") }
        }
      }
      return {
        type: "text" as const,
        text: formatImageOmittedPlaceholder(block, {
          canViewImage: opts.modelSupportsImages && !unreadableOnDisk,
        }),
      }
    })
    providerMessages[i] = { ...msg, content }
  }
  return { providerMessages, hydratedImageCount, hydratedImageBytes }
}

export function mergeAndSanitizeBuiltinTranscript(opts: {
  canonicalInitialMessages: PiMessage[]
  newMessages: PiMessage[]
  sentImageRefsByMessage: WeakMap<object, PersistedImageRefBlock[]>
}): PiMessage[] {
  const transcript = [...opts.canonicalInitialMessages]
  for (const msg of opts.newMessages) {
    if (msg.role === "system") continue
    if (msg.role === "user" && Array.isArray(msg.content)) {
      const refs = opts.sentImageRefsByMessage.get(msg)
      let index = 0
      const content = msg.content.map((block) =>
        block.type === "image" ? (refs?.[index++] ?? omittedImage) : block
      )
      // image_ref exists only in the canonical transcript, outside Pi's wire types.
      transcript.push({ ...msg, content } as PiMessage)
    } else if (msg.role === "toolResult" && Array.isArray(msg.content)) {
      transcript.push({
        ...msg,
        content: msg.content.map((block) => (block.type === "image" ? omittedToolImage : block)),
      })
    } else {
      transcript.push(msg)
    }
  }
  return transcript
}

export function reconstructImageRefsFromMessageParts(
  parts: MessagePart[] | undefined,
  attachmentThreadId?: string | null
): PersistedImageRefBlock[] {
  const refs: PersistedImageRefBlock[] = []
  for (const part of parts ?? []) {
    if (part.type !== "attachment" || part.kind !== "image" || typeof part.fileId !== "string") continue
    const meta = getChatAttachmentMeta(part.fileId)
    if (attachmentThreadId !== undefined && meta?.threadId !== attachmentThreadId) continue
    if (meta?.kind !== "image" || !isImageStorageExt(meta.storageExt) || !isImageMimeType(meta.mimeType))
      continue
    refs.push({
      type: "image_ref",
      fileId: part.fileId,
      name: part.name,
      mimeType: meta.mimeType,
      storageExt: meta.storageExt,
      width: part.width ?? meta.width ?? undefined,
      height: part.height ?? meta.height ?? undefined,
    })
  }
  return refs
}
