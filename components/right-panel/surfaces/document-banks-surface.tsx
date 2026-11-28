"use client"

import { useState, useEffect, useCallback, useMemo } from "react"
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
import { toast } from "sonner"
import { useChat } from "@/context/chat-context"
import { useRightPanelStore } from "@/lib/right-panel-store"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { DocumentBank } from "@/types/agent"

interface DocumentBanksSurfaceProps {
  onOpenBank: (bank: DocumentBank) => void
}

function formatNumber(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

export function DocumentBanksSurface({ onOpenBank }: DocumentBanksSurfaceProps) {
  const { selectedDocumentBanks, setSelectedDocumentBanks } = useChat()
  const refreshTick = useRightPanelStore((s) => s.refreshTick)
  const updateBankTabTitle = useRightPanelStore((s) => s.updateBankTabTitle)

  const [banks, setBanks] = useState<DocumentBank[]>([])
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState("")
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState("")
  const [submittingCreate, setSubmittingCreate] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState("")

  const fetchBanks = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch("/api/document-banks")
      if (!res.ok) return
      const data = await res.json()
      setBanks(Array.isArray(data) ? data : data.banks || [])
    } catch {
      toast.error("Failed to load document banks")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void fetchBanks()
  }, [fetchBanks, refreshTick])

  const filteredBanks = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return banks
    return banks.filter((b) => b.name.toLowerCase().includes(q))
  }, [banks, query])

  const selectedIds = useMemo(
    () => new Set(selectedDocumentBanks.map((b) => b.id)),
    [selectedDocumentBanks]
  )

  const allSelected =
    banks.length > 0 && banks.every((b) => selectedIds.has(b.id))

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
      const res = await fetch("/api/document-banks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: trimmed }),
      })
      if (!res.ok) {
        toast.error("Failed to create bank")
        return
      }
      const created = (await res.json()) as DocumentBank
      setNewName("")
      setCreating(false)
      await fetchBanks()
      if (created?.id) onOpenBank(created)
    } finally {
      setSubmittingCreate(false)
    }
  }

  const handleRename = async (bankId: string) => {
    const trimmed = editDraft.trim()
    setEditingId(null)
    if (!trimmed) return
    const res = await fetch(`/api/document-banks/${bankId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: trimmed }),
    })
    if (res.ok) {
      setSelectedDocumentBanks((prev) =>
        prev.map((b) => (b.id === bankId ? { ...b, name: trimmed } : b))
      )
      updateBankTabTitle(bankId, trimmed)
      await fetchBanks()
    }
  }

  const handleDelete = async (bankId: string) => {
    const res = await fetch(`/api/document-banks/${bankId}`, { method: "DELETE" })
    if (res.ok) {
      setSelectedDocumentBanks((prev) => prev.filter((b) => b.id !== bankId))
      await fetchBanks()
    }
  }

  return (
    <div className="flex flex-col h-full bg-background">
      {/* Search + New Bank bar */}
      <div className="flex items-center gap-1.5 px-3 py-2 border-b border-border/70 shrink-0">
        <div className="relative flex-1">
          <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter document banks..."
            className="w-full h-7 pl-7 pr-6 rounded-md bg-muted/50 border border-border text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          />
          {query && (
            <button
              type="button"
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
          className="h-7 px-2.5 text-xs rounded-md shrink-0 gap-1"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>New</span>
        </Button>
      </div>

      {/* Inline create form */}
      {creating && (
        <div className="px-3 py-2.5 border-b border-border/70 bg-muted/20 flex items-center gap-1.5 shrink-0">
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
            className="flex-1 h-7 px-2.5 rounded-md bg-background border border-border text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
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
        <div className="flex items-center justify-between px-3 py-1.5 border-b border-border/50 bg-sidebar/40 text-2xs text-muted-foreground shrink-0">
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
                "h-3.5 w-3.5 rounded border inline-flex items-center justify-center transition-colors",
                allSelected
                  ? "bg-primary border-primary text-primary-foreground"
                  : "border-border bg-background"
              )}
            >
              {allSelected && <Check className="h-2.5 w-2.5" />}
            </span>
            <span>{allSelected ? "Deselect all" : "Select all"}</span>
          </button>

          <span className="font-mono">
            {selectedDocumentBanks.length} active for thread
          </span>
        </div>
      )}

      {/* Banks list */}
      <div className="flex-1 overflow-y-auto p-2 space-y-1">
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
                className={cn(
                  "group flex items-center gap-2 p-2 rounded-lg border transition-colors",
                  isSelected
                    ? "border-primary/40 bg-primary/5"
                    : "border-border/60 bg-card/40 hover:bg-accent/50"
                )}
              >
                {/* Thread active checkbox */}
                <button
                  type="button"
                  onClick={() => toggleBank(bank)}
                  title={isSelected ? "Deactivate for this thread" : "Activate for this thread"}
                  className={cn(
                    "h-4 w-4 rounded border inline-flex items-center justify-center shrink-0 transition-colors",
                    isSelected
                      ? "bg-primary border-primary text-primary-foreground"
                      : "border-border bg-background hover:border-foreground/40"
                  )}
                >
                  {isSelected && <Check className="h-3 w-3" />}
                </button>

                {/* Bank info (click opens peer bank:<id> tab) */}
                <div
                  className="min-w-0 flex-1 cursor-pointer"
                  onClick={() => {
                    if (editingId !== bank.id) onOpenBank(bank)
                  }}
                >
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
                      className="w-full h-6 px-1.5 rounded bg-background border border-ring text-xs text-foreground outline-none"
                    />
                  ) : (
                    <>
                      <div className="flex items-center gap-1.5">
                        <Database className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        <span className="text-xs font-medium text-foreground truncate">
                          {bank.name}
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 text-3xs font-mono text-muted-foreground">
                        <span>
                          {bank.files.length} file{bank.files.length === 1 ? "" : "s"}
                        </span>
                        <span>·</span>
                        <span>{formatNumber(totalChunks)} chunks</span>
                        <span>·</span>
                        <span>{formatNumber(totalTokens)} tok</span>
                      </div>
                    </>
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
                    className="opacity-0 group-hover:opacity-100 p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-opacity"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(bank.id)}
                    title="Delete bank"
                    className="opacity-0 group-hover:opacity-100 p-1 rounded text-muted-foreground hover:text-destructive hover:bg-accent transition-opacity"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenBank(bank)}
                    title="Open bank tab"
                    className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent"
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
