"use client"

import { useState, useEffect, useCallback, useRef } from "react"
import {
  Upload,
  FileText,
  Trash2,
  Eye,
  Search,
  Loader2,
  Check,
  Database,
} from "lucide-react"
import { toast } from "sonner"
import { useChat } from "@/context/chat-context"
import { useRightPanelStore } from "@/lib/right-panel-store"
import { Button } from "@/components/ui/button"
import { cn, isSupportedDocFile } from "@/lib/utils"
import type { DocumentBank, DocumentBankFile } from "@/types/agent"

interface SearchHit {
  filename: string
  page: number
  score: number
  content: string
}

interface BankDetailSurfaceProps {
  bankId: string
  onPreviewFile: (file: DocumentBankFile) => void
}

export function BankDetailSurface({ bankId, onPreviewFile }: BankDetailSurfaceProps) {
  const { selectedDocumentBanks, setSelectedDocumentBanks } = useChat()
  const refreshTick = useRightPanelStore((s) => s.refreshTick)
  const bumpRefreshTick = useRightPanelStore((s) => s.bumpRefreshTick)

  const [bank, setBank] = useState<DocumentBank | null>(null)
  const [loading, setLoading] = useState(true)
  const [uploading, setUploading] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [searching, setSearching] = useState(false)
  const [searchHits, setSearchHits] = useState<SearchHit[] | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const isSelected = selectedDocumentBanks.some((b) => b.id === bankId)

  const loadBank = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch("/api/document-banks")
      if (!res.ok) return
      const data = await res.json()
      const list: DocumentBank[] = Array.isArray(data) ? data : data.banks || []
      setBank(list.find((b) => b.id === bankId) || null)
    } finally {
      setLoading(false)
    }
  }, [bankId])

  useEffect(() => {
    void loadBank()
  }, [loadBank, refreshTick])

  const uploadFiles = async (fileList: FileList | File[]) => {
    const arr = Array.from(fileList)
    if (arr.length === 0) return
    setUploading(true)
    let uploaded = 0
    for (const file of arr) {
      if (!isSupportedDocFile(file)) {
        toast.error(`Unsupported file type: ${file.name}`)
        continue
      }
      const formData = new FormData()
      formData.append("file", file)
      const res = await fetch(`/api/document-banks/${bankId}/files`, {
        method: "POST",
        body: formData,
      })
      if (!res.ok) {
        toast.error(`Failed to index ${file.name}`)
      } else {
        uploaded++
      }
    }
    setUploading(false)
    if (uploaded > 0) {
      toast.success(`Indexed ${uploaded} file${uploaded === 1 ? "" : "s"}`)
      bumpRefreshTick()
      await loadBank()
    }
  }

  const handleDeleteFile = async (filename: string) => {
    const res = await fetch(
      `/api/document-banks/${bankId}/files/${encodeURIComponent(filename)}`,
      { method: "DELETE" }
    )
    if (res.ok) {
      bumpRefreshTick()
      await loadBank()
    } else {
      toast.error(`Failed to delete ${filename}`)
    }
  }

  const handleTestSearch = async () => {
    const q = searchQuery.trim()
    if (!q) return
    setSearching(true)
    try {
      const res = await fetch(`/api/document-banks/${bankId}/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: q, topK: 5 }),
      })
      const data = await res.json()
      if (!res.ok) {
        toast.error(data.error || "Search failed")
        return
      }
      setSearchHits(data.results || [])
    } finally {
      setSearching(false)
    }
  }

  if (loading && !bank) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      </div>
    )
  }

  if (!bank) {
    return (
      <div className="flex items-center justify-center h-full text-xs text-muted-foreground">
        Document bank not found.
      </div>
    )
  }

  const totalChunks = bank.files.reduce((sum, f) => sum + (f.chunks || 0), 0)
  const totalTokens = bank.files.reduce((sum, f) => sum + (f.tokens || 0), 0)

  return (
    <div className="flex flex-col h-full bg-background overflow-y-auto">
      {/* Bank header bar */}
      <div className="flex items-center justify-between gap-2 px-3 py-2.5 border-b border-border/70 bg-muted/20 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Database className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <h3 className="text-xs font-semibold text-foreground truncate">{bank.name}</h3>
          </div>
          <div className="text-3xs font-mono text-muted-foreground mt-0.5">
            {bank.files.length} files · {totalChunks} chunks · {totalTokens.toLocaleString()} tokens
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            setSelectedDocumentBanks((prev) =>
              prev.some((b) => b.id === bank.id)
                ? prev.filter((b) => b.id !== bank.id)
                : [...prev, { id: bank.id, name: bank.name }]
            )
          }}
          className={cn(
            "inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md text-xs font-medium border transition-colors shrink-0",
            isSelected
              ? "bg-primary/15 border-primary/40 text-primary"
              : "bg-background border-border text-muted-foreground hover:text-foreground"
          )}
        >
          {isSelected && <Check className="h-3 w-3" />}
          <span>{isSelected ? "Active in thread" : "Use in thread"}</span>
        </button>
      </div>

      {/* Drag & drop upload zone */}
      <div className="p-3 border-b border-border/60 shrink-0">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".pdf,.md,.txt,.markdown"
          className="hidden"
          onChange={(e) => {
            if (e.target.files) {
              void uploadFiles(e.target.files)
              e.target.value = ""
            }
          }}
        />
        <div
          onDragOver={(e) => {
            e.preventDefault()
            setDragOver(true)
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragOver(false)
            if (e.dataTransfer.files) void uploadFiles(e.dataTransfer.files)
          }}
          onClick={() => !uploading && fileInputRef.current?.click()}
          className={cn(
            "flex flex-col items-center justify-center gap-1.5 py-4 px-3 rounded-lg border border-dashed cursor-pointer transition-colors text-center",
            dragOver
              ? "border-primary bg-primary/10"
              : "border-border hover:border-foreground/30 hover:bg-accent/40"
          )}
        >
          {uploading ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin text-primary" />
              <span className="text-xs text-muted-foreground">Indexing documents...</span>
            </>
          ) : (
            <>
              <Upload className="h-4 w-4 text-muted-foreground" />
              <span className="text-xs text-foreground/90">
                Drop <span className="font-mono">.pdf</span>, <span className="font-mono">.md</span>, or{" "}
                <span className="font-mono">.txt</span> files here, or click to upload
              </span>
            </>
          )}
        </div>
      </div>

      {/* Files list */}
      <div className="p-3 border-b border-border/60 space-y-1.5">
        <div className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
          Indexed Files
        </div>
        {bank.files.length === 0 ? (
          <div className="py-4 text-center text-xs text-muted-foreground">
            No files indexed in this bank yet.
          </div>
        ) : (
          <div className="space-y-1">
            {bank.files.map((file) => (
              <div
                key={file.id}
                className="group flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md border border-border/60 bg-card/40 hover:bg-accent/40 transition-colors"
              >
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <FileText className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="text-xs text-foreground truncate">{file.name}</div>
                    <div className="text-3xs font-mono text-muted-foreground">
                      {file.chunks} chunks · {file.tokens.toLocaleString()} tok
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => onPreviewFile(file)}
                    title={/\.pdf$/i.test(file.name) ? "Open document" : "View indexed text"}
                    aria-label={/\.pdf$/i.test(file.name) ? `Open document: ${file.name}` : `View indexed text: ${file.name}`}
                    className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent"
                  >
                    <Eye className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteFile(file.name)}
                    title="Delete file"
                    className="p-1 rounded text-muted-foreground hover:text-destructive hover:bg-accent"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Built-in Test Search box */}
      <div className="p-3 space-y-2.5">
        <div className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
          Test Semantic Search
        </div>
        <div className="flex gap-1.5">
          <div className="relative flex-1">
            <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleTestSearch()
              }}
              placeholder="Query this bank to inspect retrieved chunks..."
              className="w-full h-7 pl-7 pr-2.5 rounded-md bg-muted/50 border border-border text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            />
          </div>
          <Button
            size="sm"
            disabled={!searchQuery.trim() || searching}
            onClick={() => void handleTestSearch()}
            className="h-7 px-2.5 text-xs rounded-md shrink-0"
          >
            {searching ? <Loader2 className="h-3 w-3 animate-spin" /> : "Search"}
          </Button>
        </div>

        {searchHits !== null && (
          <div className="space-y-2">
            {searchHits.length === 0 ? (
              <p className="text-xs text-muted-foreground py-2">No matching passages found.</p>
            ) : (
              searchHits.map((hit, idx) => (
                <div
                  key={`${hit.filename}-${hit.page}-${idx}`}
                  className="p-2.5 rounded-md border border-border/70 bg-card/50 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2 text-3xs font-mono text-muted-foreground">
                    <span className="truncate text-foreground/90">
                      {hit.filename} · p.{hit.page}
                    </span>
                    <span className="px-1.5 py-0.5 rounded bg-primary/10 text-primary shrink-0">
                      {(hit.score * 100).toFixed(1)}%
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed line-clamp-4">
                    {hit.content}
                  </p>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  )
}
