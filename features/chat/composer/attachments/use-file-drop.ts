import { type DragEvent } from "react"

interface FileDropOptions {
  uploadSelectedFiles: (fileList: File[]) => Promise<void>
  dragDepthRef: React.RefObject<number>
  setIsDragOver: React.Dispatch<React.SetStateAction<boolean>>
}

export function useFileDrop({ uploadSelectedFiles, dragDepthRef, setIsDragOver }: FileDropOptions) {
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
    if (dropped.length > 0) {
      void uploadSelectedFiles(dropped)
    }
  }
  return { handleDragEnter, handleDragOver, handleDragLeave, handleDrop, handlePaste }
}
