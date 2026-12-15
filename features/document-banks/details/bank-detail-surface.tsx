"use client"

import { useState, useRef } from "react"
import { Upload, FileText, Trash2, Eye, Search, Loader2, Check, Database } from "lucide-react"
import { useChat } from "@/features/chat/use-chat"
import { useBankList } from "../catalog/use-bank-list"
import { useBankSearch } from "../search/use-bank-search"
import { useBankFiles } from "../uploads/use-bank-files"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { ACCEPTED_ATTACHMENT_TYPES } from "@/shared/documents/supported-formats"
import type { DocumentBankFile } from "@/shared/contracts/documents"

interface BankDetailSurfaceProps {
  bankId: string
  onPreviewFile: (file: DocumentBankFile) => void
}

export function BankDetailSurface(props: BankDetailSurfaceProps) {
  return <BankDetail key={props.bankId} {...props} />
}
function BankDetail({ bankId, onPreviewFile }: BankDetailSurfaceProps) {
  const { selectedDocumentBanks, setSelectedDocumentBanks } = useChat((state) => ({
    selectedDocumentBanks: state.selectedDocumentBanks,
    setSelectedDocumentBanks: state.setSelectedDocumentBanks,
  }))
  const { banks, loading, refresh } = useBankList()
  const bank = banks.find((item) => item.id === bankId)
  const [dragOver, setDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const isSelected = selectedDocumentBanks.some((item) => item.id === bankId)
  const { uploadFiles, uploading, handleDeleteFile } = useBankFiles(bankId, refresh)
  const { searchQuery, setSearchQuery, searchHits, searching, handleTestSearch } = useBankSearch(bankId)
  if (loading && !bank) {
    return (
      <div data-banks="" className="flex h-full items-center justify-center bg-[#131313]">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      </div>
    )
  }

  if (!bank) {
    return (
      <div
        data-banks=""
        className="flex h-full items-center justify-center text-xs text-muted-foreground bg-[#131313]"
      >
        Document bank not found.
      </div>
    )
  }

  const totalChunks = bank.files.reduce((sum, f) => sum + (f.chunks || 0), 0)
  const totalTokens = bank.files.reduce((sum, f) => sum + (f.tokens || 0), 0)

  return (
    <div data-banks="" className="flex h-full flex-col overflow-y-auto bg-[#131313]">
      {/* Bank header bar */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-[15px] py-2.5 border-[#292929] bg-transparent">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Database className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <h3 className="truncate font-semibold text-foreground text-sm">{bank.name}</h3>
          </div>
          <div data-bank-stats="" className="mt-0.5 font-sans text-[11px] text-[#919191]">
            {bank.files.length} files · {totalChunks} chunks · {totalTokens.toLocaleString()} tokens
          </div>
        </div>

        <button
          type="button"
          aria-pressed={isSelected}
          onClick={() => {
            setSelectedDocumentBanks((prev) =>
              prev.some((b) => b.id === bank.id)
                ? prev.filter((b) => b.id !== bank.id)
                : [...prev, { id: bank.id, name: bank.name }]
            )
          }}
          className={cn(
            "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[6px] border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring border-[#303030]",
            isSelected
              ? "border-primary/40 bg-[#252525] text-foreground"
              : "border-border text-muted-foreground hover:text-foreground bg-[#1d1d1d]"
          )}
        >
          {isSelected && <Check className="h-3 w-3" />}
          <span>{isSelected ? "Active in thread" : "Use in thread"}</span>
        </button>
      </div>

      {/* Drag & drop upload zone */}
      <div className="shrink-0 border-b px-[15px] py-3 border-[#292929]">
        <input
          ref={fileInputRef}
          type="file"
          aria-label="Upload documents to bank"
          multiple
          accept={ACCEPTED_ATTACHMENT_TYPES}
          className="hidden"
          onChange={(e) => {
            if (e.target.files) {
              void uploadFiles(e.target.files)
              e.target.value = ""
            }
          }}
        />
        <button
          type="button"
          data-upload=""
          disabled={uploading}
          aria-busy={uploading}
          onDragOver={(e) => {
            e.preventDefault()
            setDragOver(true)
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragOver(false)
            if (!uploading && e.dataTransfer.files) void uploadFiles(e.dataTransfer.files)
          }}
          onClick={() => !uploading && fileInputRef.current?.click()}
          className={cn(
            "flex w-full items-center justify-start gap-3 rounded-[7px] p-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            dragOver ? "bg-[#343434]" : "bg-[#202020] enabled:hover:bg-[#282828]"
          )}
        >
          {uploading ? (
            <>
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
              <span role="status" className="text-xs text-muted-foreground">
                Indexing documents...
              </span>
            </>
          ) : (
            <>
              <Upload className="pointer-events-none h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="pointer-events-none flex min-w-0 flex-col gap-0.5">
                <strong className="text-xs font-semibold text-foreground">Upload files</strong>
                <small className="text-[11px] text-muted-foreground">
                  Click to browse or drop documents and source files
                </small>
              </span>
            </>
          )}
        </button>
      </div>

      {/* Files list */}
      <div className="space-y-1.5 border-b px-[15px] py-3 border-[#292929]">
        <div className="font-medium text-xs normal-case tracking-normal text-foreground">Indexed Files</div>
        {bank.files.length === 0 ? (
          <div className="py-4 text-center text-xs text-muted-foreground">
            No files indexed in this bank yet.
          </div>
        ) : (
          <div className="space-y-1">
            {bank.files.map((file) => (
              <div
                key={file.id}
                className="flex items-center justify-between gap-2 rounded-md bg-transparent px-2.5 py-1.5 transition-colors hover:bg-[#212121]"
              >
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <FileText className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="text-xs text-foreground truncate">{file.name}</div>
                    <div className="font-sans text-[11px] text-[#919191]">
                      {file.chunks} chunks · {file.tokens.toLocaleString()} tok
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => onPreviewFile(file)}
                    title={/\.pdf$/i.test(file.name) ? "Open document" : "View indexed text"}
                    aria-label={
                      /\.pdf$/i.test(file.name)
                        ? `Open document: ${file.name}`
                        : `View indexed text: ${file.name}`
                    }
                    className="rounded-[4px] p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <Eye className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteFile(file.name)}
                    title="Delete file"
                    className="rounded-[4px] p-1 text-muted-foreground hover:bg-accent hover:text-destructive focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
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
      <div className="space-y-2.5 px-[15px] py-3">
        <div className="font-medium text-xs normal-case tracking-normal text-foreground">
          Test Semantic Search
        </div>
        <div className="flex gap-1.5">
          <div className="relative min-w-0 flex-1">
            <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleTestSearch()
              }}
              placeholder="Query this bank to inspect retrieved chunks..."
              className="h-[33px] w-full rounded-[6px] border pl-7 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring border-[#303030] bg-[#1d1d1d]"
            />
          </div>
          <Button
            size="sm"
            disabled={!searchQuery.trim() || searching}
            onClick={() => void handleTestSearch()}
            className="h-[33px] shrink-0 px-2.5 text-xs rounded-[6px] border border-[#303030] bg-[#1d1d1d] text-foreground hover:bg-[#282828]"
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
                  className="space-y-1 rounded-md border p-2.5 border-[#292929] bg-[#191919]"
                >
                  <div className="flex items-center justify-between gap-2 text-3xs font-mono text-muted-foreground">
                    <span className="truncate text-foreground/90">
                      {hit.filename} · p.{hit.page}
                    </span>
                    <span className="px-1.5 py-0.5 rounded bg-primary/10 text-primary shrink-0">
                      Rank {idx + 1}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed line-clamp-4">{hit.content}</p>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  )
}
