"use client"

import { useRef, useState, useEffect } from "react"
import type { UploadedFileContext } from "@/types/agent"
import { Button } from "@/components/ui/button"
import { X, FileText, Loader2, ChevronUp, Trash2 } from "lucide-react"
import { cn, formatTokens, isSupportedDocFile } from "@/lib/utils"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { useChat } from "@/context/chat-context"
import { toast } from "sonner"

interface FileManagerProps {
  files: UploadedFileContext[]
  setFiles: (files: UploadedFileContext[]) => void
  isUploading: boolean
  setIsUploading: (value: boolean) => void
}

export function FileManager({ files, setFiles, isUploading, setIsUploading }: FileManagerProps) {
  const { currentThread } = useChat()
  const inputRef = useRef<HTMLInputElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const [isOpen, setIsOpen] = useState(false)

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false)
      }
    }
    if (isOpen) document.addEventListener("mousedown", handleClickOutside)
    return () => document.removeEventListener("mousedown", handleClickOutside)
  }, [isOpen])

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = e.target.files
    if (!selectedFiles || selectedFiles.length === 0) return

    setIsUploading(true)
    const newFiles: UploadedFileContext[] = []

    try {
      for (const file of Array.from(selectedFiles)) {
        if (!isSupportedDocFile(file)) {
          toast.error(`Unsupported file type: ${file.name}`)
          continue
        }

        const existingNames = [...files, ...newFiles].map((f) => f.name.toLowerCase())
        if (existingNames.includes(file.name.toLowerCase())) {
          continue
        }

        const formData = new FormData()
        formData.append("file", file)
        if (currentThread?.id) formData.append("threadId", currentThread.id)

        const response = await fetch("/api/files/process", {
          method: "POST",
          body: formData,
        })

        if (!response.ok) {
          const error = await response.json().catch(() => ({}))
          toast.error(`Failed to index ${file.name}: ${error.error || response.statusText}`)
          continue
        }

        const indexed: UploadedFileContext = await response.json()
        newFiles.push(indexed)
      }

      if (newFiles.length > 0) {
        setFiles([...files, ...newFiles])
        setIsOpen(true)
        toast.success(`Indexed ${newFiles.length} document${newFiles.length > 1 ? "s" : ""}`)
      }
    } catch (error) {
      console.error("Error uploading files:", error)
      toast.error("Failed to upload file")
    } finally {
      setIsUploading(false)
      if (inputRef.current) inputRef.current.value = ""
    }
  }

  const removeFile = async (file: UploadedFileContext) => {
    try {
      await fetch(`/api/files/clear?fileId=${encodeURIComponent(file.id)}`, {
        method: "DELETE",
      })
    } catch {
      // ignore
    }
    const next = files.filter((f) => f.id !== file.id)
    setFiles(next)
    if (next.length === 0) setIsOpen(false)
  }

  const clearAllFiles = async () => {
    try {
      const qs = currentThread?.id ? `?threadId=${encodeURIComponent(currentThread.id)}` : ""
      const res = await fetch(`/api/files/clear${qs}`, {
        method: "DELETE", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileIds: files.map(f => f.id) }),
      })
      if (!res.ok) throw new Error("Unable to clear attachments")
    } catch (error) {
      console.error("Error clearing files:", error)
      toast.error("Unable to clear attachments")
      return
    }
    setFiles([])
    setIsOpen(false)
  }

  const totalTokens = files.reduce((sum, f) => sum + (f.tokens ?? 0), 0)
  const displayText =
    files.length === 0
      ? null
      : files.length === 1
        ? files[0].name.length > 15
          ? `${files[0].name.slice(0, 12)}...`
          : files[0].name
        : `${files.length} files`

  return (
    <div className="relative" ref={dropdownRef}>
      <input
        ref={inputRef}
        type="file"
        accept=".pdf,.md,.markdown,.txt,.json,.csv,.ts,.tsx,.js,.jsx,.py,.go,.rs,.java,.c,.cpp,.h,.css,.html,.yaml,.yml,.toml,.sql"
        multiple
        onChange={handleFileSelect}
        className="hidden"
      />

      <TooltipProvider delayDuration={400}>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size={files.length === 0 ? "icon" : "default"}
              className={cn(
                "flex items-center h-8 px-2 text-xs rounded-md transition-colors",
                files.length > 0
                  ? "text-purple-400 bg-transparent hover:bg-muted/80"
                  : "text-gray-200 bg-transparent hover:bg-muted/80"
              )}
              onClick={(e) => {
                e.preventDefault()
                e.stopPropagation()
                if (files.length === 0) inputRef.current?.click()
                else setIsOpen(!isOpen)
              }}
              disabled={isUploading}
            >
              {isUploading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <>
                  <FileText className="h-4 w-4" />
                  {displayText && <span className="ml-1.5 truncate">{displayText}</span>}
                </>
              )}
              {files.length > 0 && (
                <ChevronUp
                  className={cn(
                    "h-3.5 w-3.5 transition-transform ml-1.5 flex-shrink-0",
                    !isOpen && "rotate-180"
                  )}
                />
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent
            side="top"
            className="bg-muted text-muted-foreground rounded-xl shadow-lg border border-gray-700 px-3 py-1.5"
          >
            <p>Attach & index documents (PDF, MD, TXT, code)</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>

      {isOpen && files.length > 0 && (
        <div
          className="absolute bottom-full left-0 mb-2 w-[320px] max-h-[300px] bg-muted text-muted-foreground rounded-xl shadow-lg z-[60] border border-gray-700 flex flex-col overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between px-4 py-3 border-b border-gray-700">
            <div className="flex items-center gap-2">
              <FileText className="h-4 w-4 text-purple-400" />
              <span className="text-sm font-medium text-gray-100">
                Indexed Files ({files.length})
              </span>
              <span className="text-xs text-gray-400">{formatTokens(totalTokens)} tokens</span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-6 w-6 p-1 text-gray-400 hover:text-red-400"
              onClick={() => void clearAllFiles()}
              title="Remove all files"
            >
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>

          <div className="flex-1 overflow-y-auto">
            {files.map((file) => (
              <div
                key={file.id}
                className="flex items-center justify-between w-full px-4 py-2.5 text-left text-sm group hover:bg-[#35373c]"
              >
                <div className="flex items-center overflow-hidden mr-2">
                  <FileText className="h-4 w-4 text-purple-400 mr-2 flex-shrink-0" />
                  <div className="min-w-0">
                    <div className="font-medium text-gray-100 truncate" title={file.name}>
                      {file.name}
                    </div>
                    <div className="text-xs text-gray-400">
                      {formatTokens(file.tokens)} tokens · {file.chunks} chunks
                    </div>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6 p-1 text-gray-400 opacity-0 group-hover:opacity-100 hover:text-red-400"
                  onClick={() => void removeFile(file)}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            ))}
          </div>

          <div className="border-t border-gray-700 p-2">
            <Button
              type="button"
              variant="ghost"
              className="w-full justify-center px-4 py-2 text-sm text-gray-200 hover:bg-[#35373c] rounded-md"
              onClick={() => inputRef.current?.click()}
              disabled={isUploading}
            >
              {isUploading ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  Indexing...
                </>
              ) : (
                <>
                  <FileText className="h-4 w-4 mr-2" />
                  Add More Documents
                </>
              )}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
