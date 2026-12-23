"use client"

import { useState, useMemo } from "react"
import {
  Library,
  Plus,
  Search,
  Check,
  Pencil,
  Trash2,
  Loader2,
  ChevronRight,
  X,
  Database,
} from "lucide-react"
import { saveBank, deleteBank } from "./use-bank-list"
import { useBankList } from "./use-bank-list"
import { toast } from "sonner"
import { useChat } from "@/features/chat/use-chat"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { DocumentBank } from "@/shared/contracts/documents"

interface DocumentBanksSurfaceProps {
  onOpenBank: (bank: DocumentBank) => void
}

function formatNumber(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

export function DocumentBanksSurface({ onOpenBank }: DocumentBanksSurfaceProps) {
  const { activeSpace, selectedDocumentBanks, setSelectedDocumentBanks } = useChat((state) => ({
    activeSpace: state.activeSpace,
    selectedDocumentBanks: state.selectedDocumentBanks,
    setSelectedDocumentBanks: state.setSelectedDocumentBanks,
  }))
  const isCodeSpace = activeSpace === "code"
  const { banks, loading, refresh } = useBankList()
  const updateBankTabTitle = useRightPanelStore((s) => s.updateBankTabTitle)

  const [query, setQuery] = useState("")
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState("")
  const [submittingCreate, setSubmittingCreate] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState("")

  const filteredBanks = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return banks
    return banks.filter((b) => b.name.toLowerCase().includes(q))
  }, [banks, query])

  const selectedIds = useMemo(() => new Set(selectedDocumentBanks.map((b) => b.id)), [selectedDocumentBanks])

  const allSelected = banks.length > 0 && banks.every((b) => selectedIds.has(b.id))

  const toggleBank = (bank: DocumentBank) => {
    setSelectedDocumentBanks((prev) =>
      prev.some((b) => b.id === bank.id)
        ? prev.filter((b) => b.id !== bank.id)
        : [...prev, { id: bank.id, name: bank.name }]
    )
  }

  const handleCreate = async () => {
    const trimmed = newName.trim()
    if (!trimmed) return
    setSubmittingCreate(true)
    try {
      const created = await saveBank(trimmed)
      setNewName("")
      setCreating(false)
      refresh()
      if (created?.id) onOpenBank(created)
    } catch {
      toast.error("Failed to create bank")
    } finally {
      setSubmittingCreate(false)
    }
  }

  const handleRename = async (bankId: string) => {
    const trimmed = editDraft.trim()
    setEditingId(null)
    if (!trimmed) return
    try {
      await saveBank(trimmed, bankId)
      setSelectedDocumentBanks((prev) => prev.map((b) => (b.id === bankId ? { ...b, name: trimmed } : b)))
      updateBankTabTitle(bankId, trimmed)
      refresh()
    } catch {
      toast.error("Failed to rename bank")
    }
  }

  const handleDelete = async (bankId: string) => {
    try {
      await deleteBank(bankId)
      setSelectedDocumentBanks((prev) => prev.filter((b) => b.id !== bankId))
      refresh()
    } catch {
      toast.error("Failed to delete bank")
    }
  }

  return (
    <div data-banks="" className="flex h-full flex-col bg-[#131313]">
      {/* Search + New Bank bar */}
      <div className="flex shrink-0 items-center gap-1.5 border-b px-[15px] py-2 border-[#292929]">
        <div className="relative flex-1">
          <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter document banks..."
            className="h-[33px] w-full rounded-[6px] border pl-7 pr-6 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring border-[#303030] bg-[#1d1d1d]"
          />
          {query && (
            <button
              type="button"
              aria-label="Clear bank filter"
              onClick={() => setQuery("")}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        <Button
          size="sm"
          onClick={() => setCreating((v) => !v)}
          className="h-[33px] shrink-0 gap-1 px-2.5 text-xs rounded-[6px] border border-[#303030] bg-[#1d1d1d] text-foreground hover:bg-[#282828]"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>New</span>
        </Button>
      </div>

      {/* Inline create form */}
      {creating && (
        <div className="flex shrink-0 items-center gap-1.5 border-b px-[15px] py-2.5 border-[#292929] bg-transparent">
          <input
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleCreate()
              else if (e.key === "Escape") {
                setCreating(false)
                setNewName("")
              }
            }}
            placeholder="Bank name (e.g. Architecture Docs)"
            className="h-7 min-w-0 flex-1 rounded-md border px-2.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring border-[#303030] bg-[#1d1d1d]"
          />
          <Button
            size="sm"
            disabled={!newName.trim() || submittingCreate}
            onClick={() => void handleCreate()}
            className="h-7 px-2.5 text-xs rounded-md"
          >
            {submittingCreate ? <Loader2 className="h-3 w-3 animate-spin" /> : "Create"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setCreating(false)
              setNewName("")
            }}
            className="h-7 px-2 text-xs rounded-md"
          >
            Cancel
          </Button>
        </div>
      )}

      {/* Select all / status bar */}
      {banks.length > 0 && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b px-[15px] py-1.5 text-2xs text-muted-foreground border-[#292929] bg-transparent">
          {isCodeSpace ? (
            <span className="font-sans">Used in Chat threads · manage banks here</span>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  if (allSelected) {
                    setSelectedDocumentBanks([])
                  } else {
                    setSelectedDocumentBanks(banks.map((b) => ({ id: b.id, name: b.name })))
                  }
                }}
                className="inline-flex items-center gap-1.5 hover:text-foreground transition-colors font-medium"
              >
                <span
                  className={cn(
                    "inline-flex h-3.5 w-3.5 items-center justify-center rounded-[4px] border transition-colors",
                    allSelected
                      ? "bg-primary border-primary text-primary-foreground"
                      : "border-[#666666] bg-transparent"
                  )}
                >
                  {allSelected && <Check className="h-2.5 w-2.5" />}
                </span>
                <span>{allSelected ? "Deselect all" : "Select all"}</span>
              </button>

              <span className="font-sans">{selectedDocumentBanks.length} active for thread</span>
            </>
          )}
        </div>
      )}

      {/* Banks list */}
      <div className="flex-1 space-y-1 overflow-y-auto px-[15px] py-2">
        {loading && banks.length === 0 ? (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          </div>
        ) : filteredBanks.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-14 px-6 text-center gap-2 text-xs text-muted-foreground">
            <Library className="h-6 w-6 opacity-50" />
            <p>
              {query
                ? "No matching document banks."
                : "No document banks yet. Create one to index PDFs, Markdown, or text files for RAG."}
            </p>
          </div>
        ) : (
          filteredBanks.map((bank) => {
            const isSelected = selectedIds.has(bank.id)
            const totalChunks = bank.files.reduce((sum, f) => sum + (f.chunks || 0), 0)
            const totalTokens = bank.files.reduce((sum, f) => sum + (f.tokens || 0), 0)

            return (
              <div
                key={bank.id}
                data-bank-row=""
                className={cn(
                  "group flex items-center gap-2 p-2 transition-colors rounded-[6px] border-0",
                  !isCodeSpace && isSelected
                    ? "border-primary/40 bg-[#252525]"
                    : "border-border/60 bg-transparent hover:bg-[#212121]"
                )}
              >
                {/* Thread active checkbox (Chat space only; Code runs exclude bank selections) */}
                {!isCodeSpace && (
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => toggleBank(bank)}
                    title={isSelected ? "Deactivate for this thread" : "Activate for this thread"}
                    className={cn(
                      "inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                      isSelected
                        ? "bg-primary border-primary text-primary-foreground"
                        : "hover:border-foreground/40 border-[#666666] bg-transparent"
                    )}
                  >
                    {isSelected && <Check className="h-3 w-3" />}
                  </button>
                )}

                {/* Bank info (click opens peer bank:<id> tab) */}
                <div className="min-w-0 flex-1">
                  {editingId === bank.id ? (
                    <input
                      autoFocus
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onBlur={() => void handleRename(bank.id)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleRename(bank.id)
                        else if (e.key === "Escape") setEditingId(null)
                      }}
                      className="h-6 w-full rounded border border-ring px-1.5 text-xs text-foreground outline-none bg-[#1d1d1d]"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => onOpenBank(bank)}
                      className="block w-full cursor-pointer rounded-[4px] text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      <span className="flex items-center gap-1.5">
                        <Database data-bank-icon="" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="text-xs font-medium text-foreground truncate">{bank.name}</span>
                      </span>
                      <span
                        data-bank-stats=""
                        className="mt-0.5 flex flex-wrap items-center gap-x-2 font-sans text-[11px] text-[#919191]"
                      >
                        <span>
                          {bank.files.length} file{bank.files.length === 1 ? "" : "s"}
                        </span>
                        <span>·</span>
                        <span>{formatNumber(totalChunks)} chunks</span>
                        <span>·</span>
                        <span>{formatNumber(totalTokens)} tok</span>
                      </span>
                    </button>
                  )}
                </div>

                {/* Hover actions */}
                <div className="flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setEditDraft(bank.name)
                      setEditingId(bank.id)
                    }}
                    title="Rename bank"
                    className="rounded-[4px] p-1 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(bank.id)}
                    title="Delete bank"
                    className="rounded-[4px] p-1 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-accent hover:text-destructive focus-visible:opacity-100"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenBank(bank)}
                    title="Open bank tab"
                    className="rounded-[4px] p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}
