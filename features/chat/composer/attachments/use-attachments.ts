import type { Thread } from "@/shared/contracts/threads"
import { useCallback, type DragEvent } from "react"
import { v4 as uuidv4 } from "uuid"
import { toast } from "sonner"
import { isSupportedDocFile } from "@/shared/documents/supported-formats"
import type { UploadedFileContext } from "@/shared/contracts/documents"

export interface ComposerFiles {
  files: UploadedFileContext[]
  uploadingNames: string[]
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
  const next = {
    ...drafts,
    [threadId]: {
      files: [...existing.files, ...incoming.files.filter((file) => !ids.has(file.id))],
      uploadingNames: [...new Set([...existing.uploadingNames, ...incoming.uploadingNames])],
    },
  }
  delete next[originKey]
  return next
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
  updateFiles: (update: (prev: ComposerFiles) => ComposerFiles) => void
  draftIds: React.RefObject<Map<string, string>>
}

export function useAttachments({
  currentThread,
  activeDraftKey,
  files,
  updateFiles,
  draftIds,
}: AttachmentsOptions) {
  // Upload & index files via /api/files/process
  const uploadSelectedFiles = useCallback(
    async (fileList: File[]) => {
      if (fileList.length === 0) return

      const supported: File[] = []
      const existingNames = new Set(files.map((f) => f.name.toLowerCase()))

      for (const file of fileList) {
        if (!isSupportedDocFile(file)) {
          toast.error(`Unsupported file type: ${file.name}`)
          continue
        }
        if (existingNames.has(file.name.toLowerCase())) continue
        existingNames.add(file.name.toLowerCase())
        supported.push(file)
      }

      if (supported.length === 0) return
      updateFiles((prev) => ({
        ...prev,
        uploadingNames: [...prev.uploadingNames, ...supported.map((f) => f.name)],
      }))

      // Keep one owner for the entire batch, even if the draft becomes a thread mid-upload.
      const threadId = currentThread?.ephemeral ? undefined : currentThread?.id
      const draftId = threadId ? undefined : (draftIds.current.get(activeDraftKey) ?? uuidv4())
      if (draftId) draftIds.current.set(activeDraftKey, draftId)
      let addedCount = 0
      try {
        for (const file of supported) {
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

            const uploaded = (await response.json()) as UploadedFileContext
            if (uploaded.warnings?.length) toast.warning(`${file.name}: ${uploaded.warnings.join(" ")}`)
            addedCount += 1
            updateFiles((prev) => ({
              ...prev,
              files: prev.files.some((f) => f.id === uploaded.id) ? prev.files : [...prev.files, uploaded],
            }))
          } catch (err) {
            console.error(`Error uploading ${file.name}:`, err)
            toast.error(`Failed to upload ${file.name}`)
          }
        }

        if (addedCount > 0) {
          toast.success(`Attached ${addedCount} document${addedCount > 1 ? "s" : ""}`)
        }
      } finally {
        const doneNames = new Set(supported.map((f) => f.name))
        updateFiles((prev) => ({
          ...prev,
          uploadingNames: prev.uploadingNames.filter((name) => !doneNames.has(name)),
        }))
      }
    },
    [activeDraftKey, currentThread?.ephemeral, currentThread?.id, draftIds, files, updateFiles]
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
      const draftId = draftIds.current.get(activeDraftKey)
      const qs =
        currentThread?.id && !currentThread.ephemeral
          ? `?threadId=${encodeURIComponent(currentThread.id)}`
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
  }, [activeDraftKey, currentThread?.ephemeral, currentThread?.id, draftIds, files, updateFiles])
  return { uploadSelectedFiles, handleRemoveFile, handleClearAllFiles }
}
