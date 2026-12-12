import type { Thread } from "@/shared/contracts/threads"
import { useCallback } from "react"
import { v4 as uuidv4 } from "uuid"
import { toast } from "sonner"
import { isSupportedDocFile } from "@/shared/documents/supported-formats"
import type { UploadedFileContext } from "@/shared/contracts/documents"
import type { ComposerFiles } from "@/features/chat/composer/attachments/composer-files"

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

      const added: UploadedFileContext[] = []
      try {
        for (const file of supported) {
          const formData = new FormData()
          formData.append("file", file)
          if (currentThread?.id && !currentThread.ephemeral) {
            formData.append("threadId", currentThread.id)
          } else {
            const draftId = draftIds.current.get(activeDraftKey) ?? uuidv4()
            draftIds.current.set(activeDraftKey, draftId)
            formData.append("draftId", draftId)
          }

          const response = await fetch("/api/files/process", {
            method: "POST",
            body: formData,
          })

          if (!response.ok) {
            const error = await response.json().catch(() => ({}))
            toast.error(`Failed to index ${file.name}: ${error.error || response.statusText}`)
            continue
          }

          const indexed = (await response.json()) as UploadedFileContext
          added.push(indexed)
        }

        if (added.length > 0) {
          updateFiles((prev) => ({ ...prev, files: [...prev.files, ...added] }))
          toast.success(`Indexed ${added.length} document${added.length > 1 ? "s" : ""}`)
        }
      } catch (err) {
        console.error("Error uploading files:", err)
        toast.error("Failed to upload file")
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
        await fetch(`/api/files/clear?fileId=${encodeURIComponent(file.id)}`, {
          method: "DELETE",
        })
      } catch {
        // ignore
      }
      updateFiles((prev) => ({ ...prev, files: prev.files.filter((f) => f.id !== file.id) }))
    },
    [updateFiles]
  )

  const handleClearAllFiles = useCallback(async () => {
    try {
      const qs =
        currentThread?.id && !currentThread.ephemeral
          ? `?threadId=${encodeURIComponent(currentThread.id)}`
          : ""
      const res = await fetch(`/api/files/clear${qs}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileIds: files.map((f) => f.id) }),
      })
      if (!res.ok) throw new Error("Unable to clear attachments")
      const removed = new Set(files.map((f) => f.id))
      updateFiles((prev) => ({ ...prev, files: prev.files.filter((f) => !removed.has(f.id)) }))
    } catch {
      toast.error("Unable to clear attachments")
    }
  }, [currentThread?.ephemeral, currentThread?.id, files, updateFiles])
  return { uploadSelectedFiles, handleRemoveFile, handleClearAllFiles }
}
