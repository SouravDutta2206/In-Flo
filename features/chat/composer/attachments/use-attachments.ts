import type { Thread } from "@/shared/contracts/threads"
import { useCallback, useRef, type DragEvent } from "react"
import { v4 as uuidv4 } from "uuid"
import { toast } from "sonner"
import {
  MAX_IMAGES_PER_REQUEST,
  MAX_RAW_IMAGE_UPLOAD_BYTES,
  type AttachmentKind,
} from "@/shared/contracts/attachments"
import type { UploadedFileContext } from "@/shared/contracts/documents"
import { isImageAttachment, isSupportedImageFilename } from "@/shared/documents/chat-attachment-policy"
import { isSvgUpload } from "@/shared/documents/image-mime"
import { isSupportedDocumentFilename } from "@/shared/documents/supported-formats"
import type { AttachmentScope } from "./attachment-url"

export interface UploadingAttachment {
  id: string
  name: string
  kind: AttachmentKind
  previewUrl?: string
}

export type StagedAttachment = UploadedFileContext & { ownerScope?: AttachmentScope }

export interface ComposerFiles {
  files: StagedAttachment[]
  uploadingNames: string[]
  uploadingItems?: UploadingAttachment[]
}

export const EMPTY_FILES: ComposerFiles = { files: [], uploadingNames: [] }

type DraftFiles = Record<string, ComposerFiles>

export function updateDraftFiles(
  drafts: DraftFiles,
  originKey: string,
  promotions: ReadonlyMap<string, string>,
  update: (prev: ComposerFiles) => ComposerFiles
): DraftFiles {
  const targetKey = promotions.get(originKey) ?? originKey
  return { ...drafts, [targetKey]: update(drafts[targetKey] ?? EMPTY_FILES) }
}

export function promoteDraftFiles(drafts: DraftFiles, originKey: string, threadId: string): DraftFiles {
  const incoming = drafts[originKey]
  if (!incoming) return drafts
  const existing = drafts[threadId] ?? EMPTY_FILES
  const ids = new Set(existing.files.map((f) => f.id))
  const uploadingItems = [...(existing.uploadingItems ?? []), ...(incoming.uploadingItems ?? [])]
  const next = {
    ...drafts,
    [threadId]: {
      files: [...existing.files, ...incoming.files.filter((file) => !ids.has(file.id))],
      uploadingNames: [...existing.uploadingNames, ...incoming.uploadingNames],
      ...(uploadingItems.length > 0 ? { uploadingItems } : {}),
    },
  }
  delete next[originKey]
  return next
}

const IMAGE_EXTENSIONS_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/tiff": ".tiff",
  "image/avif": ".avif",
}

function normalizeImageFilename(file: File, index: number): File {
  const mime = file.type.split(";")[0]?.trim().toLowerCase() ?? ""
  if (!mime.startsWith("image/")) return file
  if (isSvgUpload({ name: file.name, mimeType: mime })) {
    return file.name.toLowerCase().endsWith(".svg")
      ? file
      : new File([file], "pasted-image.svg", { type: mime })
  }
  if (isSupportedImageFilename(file.name)) return file
  const extension = IMAGE_EXTENSIONS_BY_MIME[mime]
  return extension
    ? new File([file], `pasted-image-${Date.now()}-${index}${extension}`, { type: mime })
    : file
}

export function useFileDrop({
  uploadSelectedFiles,
  dragDepthRef,
  setIsDragOver,
}: {
  uploadSelectedFiles: (fileList: File[]) => Promise<void>
  dragDepthRef: React.RefObject<number>
  setIsDragOver: React.Dispatch<React.SetStateAction<boolean>>
}) {
  const handlePaste = (e: ClipboardEvent) => {
    const pastedFiles = Array.from(e.clipboardData?.files ?? [])
    if (pastedFiles.length > 0) {
      e.preventDefault()
      void uploadSelectedFiles(pastedFiles)
    }
  }
  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return
    e.preventDefault()
    dragDepthRef.current += 1
    setIsDragOver(true)
  }
  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return
    e.preventDefault()
    e.dataTransfer.dropEffect = "copy"
  }
  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setIsDragOver(false)
  }
  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return
    e.preventDefault()
    dragDepthRef.current = 0
    setIsDragOver(false)
    const dropped = Array.from(e.dataTransfer.files ?? [])
    if (dropped.length > 0) void uploadSelectedFiles(dropped)
  }
  return { handleDragEnter, handleDragOver, handleDragLeave, handleDrop, handlePaste }
}

interface AttachmentsOptions {
  currentThread: Thread | null
  activeDraftKey: string
  files: UploadedFileContext[]
  allowImages: boolean
  updateFiles: (update: (prev: ComposerFiles) => ComposerFiles) => void
  draftIds: React.RefObject<Map<string, string>>
}

export function useAttachments({
  currentThread,
  activeDraftKey,
  files,
  allowImages,
  updateFiles,
  draftIds,
}: AttachmentsOptions) {
  const pendingUploads = useRef(new Map<string, { item: UploadingAttachment; owner: string }>())
  const threadId = currentThread?.ephemeral ? undefined : currentThread?.id
  const ephemeralDraftId = currentThread?.ephemeral ? currentThread.id : undefined

  // Upload & index files via /api/files/process
  const uploadSelectedFiles = useCallback(
    async (fileList: File[]) => {
      if (fileList.length === 0) return

      // Keep one owner for the entire batch, even if the draft becomes a thread mid-upload.
      const trackedDraftId = draftIds.current.get(activeDraftKey)
      const draftId = ephemeralDraftId ?? (threadId ? undefined : (trackedDraftId ?? uuidv4()))
      const owner = threadId ?? draftId ?? activeDraftKey
      const ownerScope = { threadId, draftId }
      const pending = [...pendingUploads.current.values()]
        .filter((upload) => upload.owner === owner || upload.owner === trackedDraftId)
        .map((upload) => upload.item)
      const supported: { file: File; item: UploadingAttachment }[] = []
      const existingNames = new Set(
        [...files, ...pending].filter((f) => !isImageAttachment(f)).map((f) => f.name.toLowerCase())
      )
      let imageCount = files.filter(isImageAttachment).length + pending.filter(isImageAttachment).length

      for (const [index, selectedFile] of fileList.entries()) {
        const file = normalizeImageFilename(selectedFile, index)
        const isImage =
          isSupportedImageFilename(file.name) && !isSvgUpload({ name: file.name, mimeType: file.type })
        if (isImage) {
          if (!allowImages) {
            toast.error(
              "This model doesn't support images. Switch to a vision-capable model to attach images."
            )
            continue
          }
          if (file.size > MAX_RAW_IMAGE_UPLOAD_BYTES) {
            toast.error(`${file.name} exceeds the 20 MB image upload limit.`)
            continue
          }
          if (imageCount >= MAX_IMAGES_PER_REQUEST) {
            toast.error(`Attach at most ${MAX_IMAGES_PER_REQUEST} images per request.`)
            continue
          }
          imageCount += 1
        } else {
          if (!isSupportedDocumentFilename(file.name)) {
            toast.error(`Unsupported file type: ${file.name}`)
            continue
          }
          const name = file.name.toLowerCase()
          if (existingNames.has(name)) continue
          existingNames.add(name)
        }
        const item: UploadingAttachment = {
          id: uuidv4(),
          name: file.name,
          kind: isImage ? "image" : "document",
          ...(isImage ? { previewUrl: URL.createObjectURL(file) } : {}),
        }
        supported.push({ file, item })
        pendingUploads.current.set(item.id, { item, owner })
      }

      if (supported.length === 0) return
      if (draftId && !threadId) draftIds.current.set(activeDraftKey, draftId)
      updateFiles((prev) => ({
        ...prev,
        uploadingNames: [...prev.uploadingNames, ...supported.map(({ item }) => item.name)],
        uploadingItems: [...(prev.uploadingItems ?? []), ...supported.map(({ item }) => item)],
      }))

      let addedCount = 0
      let addedImages = 0
      for (const { file, item } of supported) {
        let uploaded: UploadedFileContext | undefined
        try {
          const formData = new FormData()
          formData.append("file", file)
          if (threadId) formData.append("threadId", threadId)
          else if (draftId) formData.append("draftId", draftId)

          const response = await fetch("/api/files/process", {
            method: "POST",
            body: formData,
          })

          if (!response.ok) {
            const error = await response.json().catch(() => ({}))
            toast.error(`Failed to process ${file.name}: ${error.error || response.statusText}`)
            continue
          }

          uploaded = (await response.json()) as UploadedFileContext
          if (uploaded.warnings?.length) toast.warning(`${file.name}: ${uploaded.warnings.join(" ")}`)
          addedCount += 1
          if (isImageAttachment(uploaded)) addedImages += 1
        } catch (err) {
          console.error(`Error uploading ${file.name}:`, err)
          toast.error(`Failed to upload ${file.name}`)
        } finally {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
          pendingUploads.current.delete(item.id)
          const completed = uploaded ? { ...uploaded, ownerScope } : undefined
          updateFiles((prev) => {
            const nameIndex = prev.uploadingNames.indexOf(item.name)
            return {
              files:
                completed && !prev.files.some((f) => f.id === completed.id)
                  ? [...prev.files, completed]
                  : prev.files,
              uploadingNames: prev.uploadingNames.filter((_, index) => index !== nameIndex),
              uploadingItems: prev.uploadingItems?.filter((upload) => upload.id !== item.id),
            }
          })
        }
      }
      if (addedCount > 0) {
        const kind = addedImages === addedCount ? "image" : addedImages === 0 ? "document" : "file"
        toast.success(`Attached ${addedCount} ${kind}${addedCount === 1 ? "" : "s"}`)
      }
    },
    [activeDraftKey, allowImages, draftIds, ephemeralDraftId, files, threadId, updateFiles]
  )

  const handleRemoveFile = useCallback(
    async (file: UploadedFileContext) => {
      try {
        const res = await fetch(`/api/files/clear?fileId=${encodeURIComponent(file.id)}`, {
          method: "DELETE",
        })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        updateFiles((prev) => ({ ...prev, files: prev.files.filter((f) => f.id !== file.id) }))
      } catch {
        toast.error(`Unable to remove ${file.name}`)
      }
    },
    [updateFiles]
  )

  const handleClearAllFiles = useCallback(async () => {
    try {
      const draftId = ephemeralDraftId ?? draftIds.current.get(activeDraftKey)
      const qs = threadId
        ? `?threadId=${encodeURIComponent(threadId)}`
        : draftId
          ? `?draftId=${encodeURIComponent(draftId)}`
          : ""
      const res = await fetch(`/api/files/clear${qs}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileIds: files.map((f) => f.id) }),
      })
      if (!res.ok) throw new Error("Unable to clear attachments")
      const removed = new Set(files.map((f) => f.id))
      updateFiles((prev) => ({ ...prev, files: prev.files.filter((f) => !removed.has(f.id)) }))
      return true
    } catch {
      toast.error("Unable to clear attachments")
      return false
    }
  }, [activeDraftKey, draftIds, ephemeralDraftId, files, threadId, updateFiles])
  return { uploadSelectedFiles, handleRemoveFile, handleClearAllFiles }
}
