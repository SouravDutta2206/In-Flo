"use client"

import { useEffect } from "react"
import { create } from "zustand"
import { Check, ChevronDown, Code2, FolderOpen } from "lucide-react"
import { toast } from "sonner"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"

export interface DetectedEditor {
  id: string
  label: string
  command?: string
}

const PREFERRED_EDITOR_KEY = "inflo:preferred-editor"

interface OpenInStoreState {
  editors: DetectedEditor[]
  loaded: boolean
  loading: boolean
  preferredEditorId: string | null
  loadEditors: () => Promise<DetectedEditor[]>
  setPreferredEditorId: (id: string) => void
}

function readStoredPreferred(): string | null {
  if (typeof window === "undefined") return null
  try {
    return window.localStorage.getItem(PREFERRED_EDITOR_KEY)
  } catch {
    return null
  }
}

let inFlightFetch: Promise<DetectedEditor[]> | null = null

export const useOpenInStore = create<OpenInStoreState>((set, get) => ({
  editors: [],
  loaded: false,
  loading: false,
  preferredEditorId: null,

  loadEditors: async () => {
    const state = get()
    if (state.loaded && state.editors.length > 0) return state.editors
    if (inFlightFetch) return inFlightFetch

    set({ loading: true })
    inFlightFetch = fetch("/api/workspace/open-in", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : { editors: [] }))
      .then((data) => {
        const list: DetectedEditor[] =
          Array.isArray(data.editors) && data.editors.length > 0
            ? data.editors
            : [{ id: "explorer", label: "File Explorer" }]
        const stored = get().preferredEditorId ?? readStoredPreferred()
        const resolvedPreferred =
          stored && list.some((e) => e.id === stored) ? stored : list[0]?.id ?? "explorer"
        set({
          editors: list,
          loaded: true,
          loading: false,
          preferredEditorId: resolvedPreferred,
        })
        return list
      })
      .catch(() => {
        const fallback: DetectedEditor[] = [{ id: "explorer", label: "File Explorer" }]
        set({
          editors: fallback,
          loaded: true,
          loading: false,
          preferredEditorId: get().preferredEditorId ?? "explorer",
        })
        return fallback
      })
      .finally(() => {
        inFlightFetch = null
      })

    return inFlightFetch
  },

  setPreferredEditorId: (id) => {
    set({ preferredEditorId: id })
    try {
      window.localStorage.setItem(PREFERRED_EDITOR_KEY, id)
    } catch {
      // ignore
    }
  },
}))

export function useOpenInEditors() {
  const editors = useOpenInStore((s) => s.editors)
  const loaded = useOpenInStore((s) => s.loaded)
  const preferredEditorId = useOpenInStore((s) => s.preferredEditorId)
  const loadEditors = useOpenInStore((s) => s.loadEditors)
  const setPreferredEditorId = useOpenInStore((s) => s.setPreferredEditorId)

  useEffect(() => {
    if (!loaded) {
      void loadEditors()
    }
  }, [loaded, loadEditors])

  const primaryEditor =
    editors.find((e) => e.id === preferredEditorId) ??
    editors[0] ?? { id: "explorer", label: "File Explorer" }

  return {
    editors,
    loaded,
    primaryEditor,
    preferredEditorId: primaryEditor.id,
    setPreferredEditorId,
  }
}

export async function openPathInEditor(options: {
  root?: string | null
  path?: string
  editor: string
  reveal?: boolean
  line?: number | null
  scratch?: boolean
  /** Persist as preferred editor when true (false for explicit Reveal in File Explorer clicks). */
  remember?: boolean
}): Promise<boolean> {
  if (options.remember) {
    useOpenInStore.getState().setPreferredEditorId(options.editor)
  }

  try {
    const res = await fetch("/api/workspace/open-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        root: options.root ?? undefined,
        path: options.path,
        editor: options.editor,
        reveal: options.reveal,
        line: options.line ?? undefined,
        scratch: options.scratch === true ? true : undefined,
      }),
    })
    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      toast.error(data.error || "Failed to launch editor")
      return false
    }
    return true
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "Failed to launch editor")
    return false
  }
}

/** Crisp brand icons for editors (T3 Code inspired). */
export function EditorBrandIcon({
  editorId,
  className = "h-3.5 w-3.5 shrink-0",
}: {
  editorId: string
  className?: string
}) {
  switch (editorId) {
    case "vscode":
    case "vscode-insiders":
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className={className} fill="none">
          <path
            d="M17.5 2.5L9.5 10.1L5.2 6.8L3 7.9V16.1L5.2 17.2L9.5 13.9L17.5 21.5L21 19.8V4.2L17.5 2.5ZM17.5 7.4V16.6L12.1 12L17.5 7.4Z"
            fill={editorId === "vscode-insiders" ? "#24bfa5" : "#007acc"}
          />
        </svg>
      )
    case "cursor":
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className={className} fill="none">
          <path
            d="M12 2L20.5 7V17L12 22L3.5 17V7L12 2Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <path d="M12 2V12M20.5 7L12 12L3.5 7M12 12L20.5 17" stroke="currentColor" strokeWidth="1.5" opacity="0.7" />
        </svg>
      )
    case "antigravity":
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className={className} fill="none">
          <path
            d="M12 3L4.5 19.5C4.2 20.1 4.9 20.7 5.5 20.3L12 16L18.5 20.3C19.1 20.7 19.8 20.1 19.5 19.5L12 3Z"
            fill="currentColor"
          />
        </svg>
      )
    case "windsurf":
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className={className} fill="none">
          <path
            d="M4 17C8 17 9 6 14 6C17 6 18 11 20 11M4 12C7 12 8.5 18 13.5 18C16.5 18 18 14 20 14"
            stroke="#06b6d4"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
        </svg>
      )
    case "zed":
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className={className} fill="none">
          <path
            d="M5 5H19L5 19H19"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )
    case "explorer":
      return <FolderOpen className={cn(className, "text-muted-foreground")} />
    default:
      return <Code2 className={cn(className, "text-muted-foreground")} />
  }
}

interface OpenInPickerProps {
  workspaceRoot: string | null
  relativePath?: string | null
  isFile?: boolean
  revealLine?: number | null
  scratch?: boolean
  variant?: "panel" | "compact"
}

export function OpenInPicker({
  workspaceRoot,
  relativePath,
  isFile = false,
  revealLine,
  scratch = false,
  variant = "compact",
}: OpenInPickerProps) {
  const { editors, primaryEditor } = useOpenInEditors()

  if ((!workspaceRoot && !scratch) || editors.length === 0) return null

  const isExplorerFileReveal = primaryEditor.id === "explorer" && isFile
  const primaryTitle = isExplorerFileReveal
    ? `Reveal in ${primaryEditor.label}`
    : `Open in ${primaryEditor.label}`

  const handleOpen = (editorId: string, remember: boolean) => {
    void openPathInEditor({
      root: scratch ? undefined : workspaceRoot,
      path: scratch ? undefined : relativePath || undefined,
      editor: editorId,
      reveal: !scratch && editorId === "explorer" && isFile,
      line: !scratch && isFile ? revealLine : null,
      scratch,
      remember,
    })
  }

  if (variant === "panel") {
    return (
      <div className="flex items-center h-8 rounded-lg hover:bg-accent/60 transition-colors">
        <button
          type="button"
          onClick={() => handleOpen(primaryEditor.id, true)}
          title={primaryTitle}
          className="flex items-center gap-2.5 min-w-0 flex-1 h-full pl-2.5 pr-1 text-left"
        >
          <EditorBrandIcon editorId={primaryEditor.id} className="h-4 w-4 shrink-0" />
          <span className="text-[13px] font-medium text-foreground truncate">
            {primaryTitle}
          </span>
        </button>

        {editors.length > 1 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Choose editor"
                title="Choose editor"
                className="h-full px-2 text-muted-foreground hover:text-foreground inline-flex items-center"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52 bg-popover border-border p-1">
              {editors.map((ed) => (
                <DropdownMenuItem
                  key={ed.id}
                  onSelect={() => handleOpen(ed.id, true)}
                  className={cn(
                    "text-xs gap-2 cursor-pointer",
                    ed.id === primaryEditor.id && "bg-accent/60 font-medium"
                  )}
                >
                  <EditorBrandIcon editorId={ed.id} className="h-3.5 w-3.5 shrink-0" />
                  <span className="flex-1 truncate">
                    {ed.id === "explorer" && isFile ? `Reveal in ${ed.label}` : ed.label}
                  </span>
                  {ed.id === primaryEditor.id && (
                    <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                  )}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    )
  }

  // Compact split button matching T3 Code FilePreviewPanel OpenInPicker
  return (
    <div
      role="group"
      aria-label="Open in editor"
      className="inline-flex items-center rounded-md border border-border/70 bg-background shrink-0 overflow-hidden"
    >
      <button
        type="button"
        onClick={() => handleOpen(primaryEditor.id, true)}
        title={primaryTitle}
        aria-label={primaryTitle}
        className="h-6 px-1.5 inline-flex items-center gap-1.5 text-2xs font-medium text-foreground/90 hover:text-foreground hover:bg-accent transition-colors"
      >
        <EditorBrandIcon editorId={primaryEditor.id} className="h-3.5 w-3.5 shrink-0" />
        <span className="hidden xl:inline">{primaryEditor.label}</span>
      </button>

      {editors.length > 1 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Choose editor"
              title="Choose editor"
              className="h-6 w-4 inline-flex items-center justify-center border-l border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            >
              <ChevronDown className="h-3 w-3" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52 bg-popover border-border p-1">
            {editors.map((ed) => (
              <DropdownMenuItem
                key={ed.id}
                onSelect={() => handleOpen(ed.id, true)}
                className={cn(
                  "text-xs gap-2 cursor-pointer",
                  ed.id === primaryEditor.id && "bg-accent/60 font-medium"
                )}
              >
                <EditorBrandIcon editorId={ed.id} className="h-3.5 w-3.5 shrink-0" />
                <span className="flex-1 truncate">
                  {ed.id === "explorer" && isFile ? `Reveal in ${ed.label}` : ed.label}
                </span>
                {ed.id === primaryEditor.id && (
                  <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                )}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}
