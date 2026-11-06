"use client"

import { useState, useEffect, useCallback } from "react"
import { FolderOpen, Folder, ArrowUp, Check, Loader2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useChat } from "@/context/chat-context"
import { toast } from "sonner"

interface DirEntry {
  name: string
  path: string
}

export function WorkspacePicker() {
  const { currentThread, settings, updateThreadWorkspace } = useChat()
  const [open, setOpen] = useState(false)
  const [browsePath, setBrowsePath] = useState("")
  const [pathInput, setPathInput] = useState("")
  const [parentPath, setParentPath] = useState<string | null>(null)
  const [dirs, setDirs] = useState<DirEntry[]>([])
  const [loading, setLoading] = useState(false)

  const activeWorkspace = currentThread?.workspacePath || settings.defaultWorkspace || ""

  const folderLabel = activeWorkspace
    ? activeWorkspace.split(/[\\/]/).filter(Boolean).pop() || activeWorkspace
    : "Select Workspace"

  const browse = useCallback(async (targetPath: string) => {
    setLoading(true)
    try {
      const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : ""
      const res = await fetch(`/api/workspace${qs}`)
      if (!res.ok) return
      const data = (await res.json()) as {
        current: string
        parent: string | null
        directories: DirEntry[]
      }
      setBrowsePath(data.current)
      setPathInput(data.current)
      setParentPath(data.parent)
      setDirs(data.directories || [])
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open) {
      void browse(activeWorkspace)
    }
  }, [open, activeWorkspace, browse])

  const commitPath = async (candidate: string) => {
    const trimmed = candidate.trim()
    if (!trimmed) return
    const res = await fetch("/api/workspace", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: trimmed }),
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({}))
      toast.error(err.error || "Invalid folder path")
      return
    }
    const { path: validPath } = (await res.json()) as { path: string }
    await updateThreadWorkspace(validPath)
    toast.success(`Workspace set to ${validPath}`)
    setOpen(false)
  }

  const handleNativeBrowse = async () => {
    if (typeof window === "undefined" || !window.infloDesktop?.pickDirectory) return
    const picked = await window.infloDesktop.pickDirectory(activeWorkspace || undefined)
    if (picked) {
      await commitPath(picked)
    }
  }

  const [hasNativePicker, setHasNativePicker] = useState(false)

  useEffect(() => {
    setHasNativePicker(Boolean(window.infloDesktop?.pickDirectory))
  }, [])

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          title={activeWorkspace || "Choose workspace directory for coding tools"}
          className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground rounded-md max-w-[180px]"
        >
          <FolderOpen className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          <span className="truncate font-mono">{folderLabel}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-96 p-3 bg-popover border-border rounded-lg shadow-xl space-y-3"
      >
        <div className="space-y-1">
          <div className="text-xs font-semibold text-foreground">Coding Workspace</div>
          <p className="text-[11px] text-muted-foreground">
            Filesystem and shell tools are sandboxed to this directory.
          </p>
        </div>

        <div className="flex gap-1.5">
          <Input
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void commitPath(pathInput)
            }}
            placeholder="D:\Projects\..."
            className="h-8 text-xs font-mono rounded-lg bg-background"
          />
          {hasNativePicker && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void handleNativeBrowse()}
              title="Browse with system folder picker"
              className="h-8 px-2.5 rounded-md text-xs shrink-0"
            >
              <FolderOpen className="h-3.5 w-3.5" />
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            onClick={() => void commitPath(pathInput)}
            className="h-8 px-3 rounded-md text-xs shrink-0"
          >
            <Check className="h-3.5 w-3.5 mr-1" />
            Use
          </Button>
        </div>

        <div className="border border-border rounded-lg overflow-hidden">
          <div className="flex items-center justify-between px-2.5 py-1.5 bg-muted/40 border-b border-border text-[11px]">
            <span className="font-mono text-muted-foreground truncate">{browsePath}</span>
            {parentPath && (
              <button
                type="button"
                onClick={() => void browse(parentPath)}
                className="flex items-center gap-1 text-primary hover:underline shrink-0 ml-2"
              >
                <ArrowUp className="h-3 w-3" />
                Up
              </button>
            )}
          </div>
          <div className="max-h-48 overflow-y-auto divide-y divide-border/40">
            {loading ? (
              <div className="flex items-center justify-center py-6">
                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
              </div>
            ) : dirs.length === 0 ? (
              <div className="py-4 text-center text-xs text-muted-foreground">
                No subdirectories
              </div>
            ) : (
              dirs.map((d) => (
                <button
                  key={d.path}
                  type="button"
                  onClick={() => void browse(d.path)}
                  onDoubleClick={() => void commitPath(d.path)}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 text-xs text-left hover:bg-muted/40 transition-colors"
                >
                  <Folder className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <span className="truncate">{d.name}</span>
                </button>
              ))
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
