import { useRef, useState } from "react"
import { toast } from "sonner"
import { isSupportedDocFile } from "@/shared/documents/supported-formats"

export function useBankFiles(bankId: string, refresh: () => void) {
  const [uploading, setUploading] = useState(false)
  const inProgress = useRef(false)
  const endpoint = "/api/document-banks/" + encodeURIComponent(bankId) + "/files"
  async function uploadFiles(list: FileList | File[]) {
    if (!list.length || inProgress.current) return
    inProgress.current = true
    setUploading(true)
    let uploaded = 0
    try {
      for (const file of Array.from(list)) {
        if (!isSupportedDocFile(file)) {
          toast.error("Unsupported file type: " + file.name)
          continue
        }
        const form = new FormData()
        form.append("file", file)
        try {
          const response = await fetch(endpoint, { method: "POST", body: form })
          if (!response.ok) throw new Error("Indexing failed")
          uploaded++
        } catch {
          toast.error("Failed to index " + file.name)
        }
      }
    } finally {
      inProgress.current = false
      setUploading(false)
      if (uploaded) {
        toast.success("Indexed " + uploaded + (uploaded === 1 ? " file" : " files"))
        refresh()
      }
    }
  }
  async function handleDeleteFile(filename: string) {
    try {
      const response = await fetch(endpoint + "/" + encodeURIComponent(filename), { method: "DELETE" })
      if (!response.ok) throw new Error("Deletion failed")
      refresh()
    } catch {
      toast.error("Failed to delete " + filename)
    }
  }
  return { uploadFiles, uploading, handleDeleteFile }
}
