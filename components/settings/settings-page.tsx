"use client"

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import {
  Download,
  FolderOpen,
  HardDrive,
  KeyRound,
  Save,
  SlidersHorizontal,
  X,
} from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Progress } from "@/components/ui/progress"
import { Badge } from "@/components/ui/badge"
import { Switch } from "@/components/ui/switch"
import { useChat } from "@/context/chat-context"
import { ProvidersTab } from "@/components/settings/providers-tab"
import {
  useSettingsModalStore,
  type SettingsTabId,
} from "@/lib/settings-modal-store"
import type { ApprovalPolicy, CacheRetention } from "@/types/agent"
import { cn } from "@/lib/utils"

const NAV_ITEMS: Array<{
  id: SettingsTabId
  label: string
  title: string
  description: string
  icon: typeof KeyRound
}> = [
  {
    id: "providers",
    label: "Providers",
    title: "Providers & Coding Agents",
    description:
      "Configure shared API keys, subscription sign-ins, and external ACP coding agents.",
    icon: KeyRound,
  },
  {
    id: "ollama",
    label: "Local Models",
    title: "Ollama Local Models",
    description: "Manage your local Ollama endpoint, context window, and downloaded models.",
    icon: HardDrive,
  },
  {
    id: "workspace",
    label: "Workspace & Cache",
    title: "Workspace & Performance",
    description: "Default project sandbox, tool permissions, and prompt cache retention.",
    icon: SlidersHorizontal,
  },
]

interface SettingsSurfaceProps {
  mode?: "modal" | "page"
  initialTab?: SettingsTabId
  focusAgentId?: string | null
  onTabChange?: (tab: SettingsTabId) => void
  onClose?: () => void
}

function SettingsSurface({
  mode = "page",
  initialTab,
  focusAgentId,
  onTabChange,
  onClose,
}: SettingsSurfaceProps) {
  const { settings, externalAgents, updatePreferences } = useChat()
  const router = useRouter()

  const [localTab, setLocalTab] = useState<SettingsTabId>(initialTab || "providers")
  const activeTab: SettingsTabId = mode === "modal" && initialTab ? initialTab : localTab
  const setActiveTab = (tab: SettingsTabId) => {
    setLocalTab(tab)
    onTabChange?.(tab)
  }
  const [ollamaUrl, setOllamaUrl] = useState(settings.ollamaBaseUrl || "http://127.0.0.1:11434")
  const [defaultWorkspace, setDefaultWorkspace] = useState(settings.defaultWorkspace || "")
  const [savingId, setSavingId] = useState<string | null>(null)
  const [hasNativePicker, setHasNativePicker] = useState(false)

  // Ollama pull state
  const [pullModelName, setPullModelName] = useState("")
  const [isPulling, setIsPulling] = useState(false)
  const [pullProgress, setPullProgress] = useState(0)
  const [pullStatus, setPullStatus] = useState("")

  useEffect(() => {
    if (initialTab) setLocalTab(initialTab)
  }, [initialTab])

  useEffect(() => {
    setHasNativePicker(Boolean(window.infloDesktop?.pickDirectory))
    if (mode === "page" && !initialTab) {
      try {
        const raw = new URLSearchParams(window.location.search).get("tab")
        if (raw === "agents" || raw === "api-keys" || raw === "providers") setActiveTab("providers")
        else if (raw === "ollama") setActiveTab("ollama")
        else if (raw === "agent" || raw === "workspace") setActiveTab("workspace")
      } catch {
        // ignore
      }
    }
  }, [initialTab, mode])

  useEffect(() => {
    setOllamaUrl(settings.ollamaBaseUrl || "http://127.0.0.1:11434")
    setDefaultWorkspace(settings.defaultWorkspace || "")
  }, [settings.ollamaBaseUrl, settings.defaultWorkspace])

  const handleClose = () => {
    if (onClose) onClose()
    else router.push("/")
  }

  // Close on Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Don't close outer modal if an inner Radix Dialog is open
        if (document.querySelector('[role="dialog"][data-state="open"]')) return
        e.preventDefault()
        handleClose()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  })

  const configuredProvidersCount = settings.providers.filter((p) => p.hasKey).length
  const enabledAgentsCount = externalAgents.filter((a) => a.enabled).length
  const totalActiveProvidersCount = configuredProvidersCount + enabledAgentsCount

  const handleSaveOllamaUrl = async () => {
    setSavingId("ollama")
    try {
      await updatePreferences({ ollamaBaseUrl: ollamaUrl.trim() || "http://127.0.0.1:11434" })
      toast.success("Ollama URL saved")
    } finally {
      setSavingId(null)
    }
  }

  const handleSaveWorkspace = async () => {
    const trimmed = defaultWorkspace.trim()
    if (!trimmed) return
    const check = await fetch("/api/workspace", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: trimmed }),
    })
    if (!check.ok) {
      const err = await check.json().catch(() => ({}))
      toast.error(err.error || "Invalid workspace path")
      return
    }
    const { path: validPath } = (await check.json()) as { path: string }
    await updatePreferences({ defaultWorkspace: validPath })
    toast.success("Default workspace updated")
  }

  const handlePullModel = async () => {
    if (!pullModelName.trim()) return
    setIsPulling(true)
    setPullProgress(0)
    setPullStatus("Starting download...")

    try {
      const response = await fetch("/api/ollama/pull", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: pullModelName.trim() }),
      })

      if (!response.ok) {
        const err = await response.json().catch(() => ({}))
        throw new Error(err.error || "Failed to pull model")
      }

      const reader = response.body?.getReader()
      if (!reader) throw new Error("No response stream")
      const decoder = new TextDecoder()
      let buffer = ""

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split("\n")
        buffer = lines.pop() || ""
        for (const line of lines) {
          if (!line.trim()) continue
          try {
            const parsed = JSON.parse(line) as {
              status?: string
              completed?: number
              total?: number
              error?: string
            }
            if (parsed.error) throw new Error(parsed.error)
            if (parsed.status) setPullStatus(parsed.status)
            if (parsed.completed && parsed.total && parsed.total > 0) {
              setPullProgress(Math.round((parsed.completed / parsed.total) * 100))
            }
          } catch (e) {
            if (e instanceof Error && e.message !== "Unexpected end of JSON input") {
              throw e
            }
          }
        }
      }

      toast.success(`Successfully pulled ${pullModelName.trim()}`)
      setPullModelName("")
    } catch (error) {
      toast.error(`Failed to pull model: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setIsPulling(false)
      setPullProgress(0)
      setPullStatus("")
    }
  }

  const currentNav = NAV_ITEMS.find((item) => item.id === activeTab) ?? NAV_ITEMS[0]

  return (
    <div
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose()
      }}
      className={cn(
        "fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6",
        "bg-black/45 dark:bg-black/65 backdrop-blur-md",
        "animate-in fade-in-0 duration-150"
      )}
    >
      {/* T3 Code-inspired Floating Glass Settings Shell */}
      <div
        role="region"
        aria-label="Settings"
        className={cn(
          "relative flex h-[min(86vh,760px)] w-full max-w-[960px] flex-col md:flex-row",
          "overflow-hidden rounded-2xl border border-border/80 bg-card/95 backdrop-blur-xl",
          "shadow-[0_24px_80px_-24px_rgba(0,0,0,0.65)] ring-1 ring-black/[0.04] dark:ring-white/[0.06]",
          "animate-in zoom-in-[0.98] duration-150"
        )}
      >
        {/* Left Navigation Rail (Desktop) */}
        <aside className="hidden md:flex w-56 shrink-0 flex-col border-r border-border/70 bg-sidebar/90 p-3 select-none">
          <div className="mb-3 flex items-center gap-2 px-2 pt-0.5">
            <div className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-foreground text-[10px] font-bold tracking-tight text-background">
              IF
            </div>
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold tracking-tight text-sidebar-foreground">
                Settings
              </div>
            </div>
          </div>

          <nav className="flex-1 space-y-0.5" aria-label="Settings categories">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon
              const active = activeTab === item.id
              const count = item.id === "providers" ? totalActiveProvidersCount : null
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition-colors",
                    active
                      ? "bg-sidebar-row-active font-medium text-sidebar-foreground shadow-[0_0_0_1px_hsl(var(--sidebar-border)/0.85)]"
                      : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                  )}
                >
                  <Icon
                    className={cn(
                      "h-4 w-4 shrink-0",
                      active ? "text-foreground" : "text-icon-muted"
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {count !== null && count > 0 && (
                    <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                      {count}
                    </span>
                  )}
                </button>
              )
            })}
          </nav>

          <div className="mt-auto border-t border-sidebar-border/70 px-2 pt-2.5 text-[11px] text-sidebar-muted-foreground flex items-center justify-between">
            <span>In-Flo Desktop</span>
            <kbd className="rounded border border-border/80 bg-background/70 px-1.5 py-0.5 font-mono text-[10px]">
              Esc
            </kbd>
          </div>
        </aside>

        {/* Right Main Pane (Header + Independently Scrollable Body) */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Mobile Tab Bar */}
          <div className="flex md:hidden items-center gap-1 overflow-x-auto border-b border-border/70 bg-sidebar/80 px-3 py-2 shrink-0">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon
              const active = activeTab === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs transition-colors",
                    active
                      ? "bg-sidebar-row-active font-medium text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{item.label}</span>
                </button>
              )
            })}
          </div>

          {/* Sticky Section Header */}
          <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border/70 bg-card/80 px-5 py-3.5 backdrop-blur-md">
            <div className="min-w-0">
              <h2 className="truncate text-[15px] font-semibold tracking-tight text-foreground">
                {currentNav.title}
              </h2>
              <p className="truncate text-xs text-muted-foreground">{currentNav.description}</p>
            </div>
            <button
              type="button"
              onClick={handleClose}
              aria-label="Close settings"
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </header>

          {/* Scrollable Content Viewport — min-h-0 flex-1 guarantees scrolling! */}
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
            {activeTab === "providers" && <ProvidersTab focusAgentId={focusAgentId} />}

            {activeTab === "ollama" && (
              <div className="space-y-4">
                <div className="rounded-xl border border-border/80 bg-background/60 p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold">Ollama Server Endpoint</h3>
                      <p className="text-xs text-muted-foreground">
                        Local Ollama models auto-detect streaming, reasoning, and native tool
                        calling.
                      </p>
                    </div>
                    <Badge variant="secondary" className="text-[11px] font-normal">
                      Auto-detected
                    </Badge>
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      value={ollamaUrl}
                      onChange={(e) => setOllamaUrl(e.target.value)}
                      placeholder="http://127.0.0.1:11434"
                      className="h-8 flex-1 rounded-lg font-mono text-xs"
                    />
                    <Button
                      size="sm"
                      onClick={() => void handleSaveOllamaUrl()}
                      disabled={savingId === "ollama"}
                      className="h-8 shrink-0 gap-1.5 rounded-lg px-3 text-xs"
                    >
                      <Save className="h-3.5 w-3.5" />
                      Save
                    </Button>
                  </div>
                </div>

                <div className="rounded-xl border border-border/80 bg-background/60 p-4 space-y-3">
                  <div>
                    <h3 className="text-sm font-semibold">Context Window (num_ctx)</h3>
                    <p className="text-xs text-muted-foreground">
                      Explicitly sets native Ollama context length (capped to each model&apos;s max
                      context) and keeps KV cache warm across turns.
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {[8192, 16384, 32768, 65536, 131072].map((ctx) => {
                      const active = (settings.ollamaNumCtx || 32768) === ctx
                      return (
                        <Button
                          key={ctx}
                          type="button"
                          size="sm"
                          variant={active ? "default" : "outline"}
                          className="h-7 rounded-lg px-2.5 font-mono text-xs"
                          onClick={() => {
                            void updatePreferences({ ollamaNumCtx: ctx })
                            toast.success(`Ollama context window set to ${ctx / 1024}K tokens`)
                          }}
                        >
                          {ctx / 1024}K
                        </Button>
                      )
                    })}
                  </div>
                </div>

                <div className="rounded-xl border border-border/80 bg-background/60 p-4 space-y-3">
                  <div>
                    <h3 className="text-sm font-semibold">Pull Ollama Model</h3>
                    <p className="text-xs text-muted-foreground">
                      Download models directly into {ollamaUrl}.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      type="text"
                      value={pullModelName}
                      onChange={(e) => setPullModelName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handlePullModel()
                      }}
                      placeholder="e.g. qwen3:8b, qwen2.5-coder, llama3.2"
                      className="h-8 flex-1 rounded-lg text-xs"
                      disabled={isPulling}
                    />
                    <Button
                      size="sm"
                      onClick={() => void handlePullModel()}
                      disabled={isPulling || !pullModelName.trim()}
                      className="h-8 shrink-0 gap-1.5 rounded-lg px-3 text-xs"
                    >
                      <Download className="h-3.5 w-3.5" />
                      {isPulling ? "Pulling..." : "Pull"}
                    </Button>
                  </div>
                  {isPulling && (
                    <div className="space-y-1.5 pt-1">
                      <Progress value={pullProgress} />
                      <p className="text-center text-xs text-muted-foreground">
                        {pullStatus} {pullProgress > 0 ? `(${pullProgress}%)` : ""}
                      </p>
                    </div>
                  )}
                </div>
              </div>
            )}

            {activeTab === "workspace" && (
              <div className="space-y-4">
                <div className="rounded-xl border border-border/80 bg-background/60 p-4 space-y-2.5">
                  <div>
                    <h3 className="text-sm font-semibold">Default Workspace Directory</h3>
                    <p className="text-xs text-muted-foreground">
                      Filesystem and terminal tools are strictly sandboxed to the active workspace.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      value={defaultWorkspace}
                      onChange={(e) => setDefaultWorkspace(e.target.value)}
                      placeholder="D:\Projects\..."
                      className="h-8 flex-1 rounded-lg font-mono text-xs"
                    />
                    {hasNativePicker && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={async () => {
                          const picked = await window.infloDesktop?.pickDirectory(
                            defaultWorkspace || undefined
                          )
                          if (picked) setDefaultWorkspace(picked)
                        }}
                        className="h-8 shrink-0 gap-1.5 rounded-lg text-xs"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                        Browse
                      </Button>
                    )}
                    <Button
                      size="sm"
                      onClick={() => void handleSaveWorkspace()}
                      className="h-8 shrink-0 gap-1.5 rounded-lg px-3 text-xs"
                    >
                      <Save className="h-3.5 w-3.5" />
                      Save
                    </Button>
                  </div>
                </div>

                <div className="rounded-xl border border-border/80 bg-background/60 p-4 space-y-3">
                  <div>
                    <h3 className="text-sm font-semibold">Tool Approval Policy</h3>
                    <p className="text-xs text-muted-foreground">
                      Controls confirmation prompts for file writes, edits, and terminal commands.
                    </p>
                  </div>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    {(
                      [
                        {
                          id: "ask",
                          title: "Ask Before Changes",
                          desc: "Reads auto-run; writes, edits, and shell commands ask first.",
                        },
                        {
                          id: "auto-edits",
                          title: "Auto-Approve Edits",
                          desc: "File edits run automatically; shell commands still ask.",
                        },
                        {
                          id: "auto-all",
                          title: "Full Auto (Sandboxed)",
                          desc: "All workspace tools execute without confirmation prompts.",
                        },
                      ] as Array<{ id: ApprovalPolicy; title: string; desc: string }>
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => void updatePreferences({ approvalPolicy: opt.id })}
                        className={cn(
                          "rounded-xl border p-3 text-left transition-all space-y-1",
                          settings.approvalPolicy === opt.id
                            ? "border-primary bg-primary/10 ring-1 ring-primary/30"
                            : "border-border/80 hover:bg-muted/35"
                        )}
                      >
                        <div className="text-xs font-semibold">{opt.title}</div>
                        <p className="text-[11px] leading-relaxed text-muted-foreground">
                          {opt.desc}
                        </p>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="rounded-xl border border-border/80 bg-background/60 p-4 space-y-3">
                  <div>
                    <h3 className="text-sm font-semibold">
                      Prompt Cache Retention (Built-in Agent)
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      Keeps multi-turn Code prefixes hot in Anthropic/OpenAI caches. Long (1h)
                      avoids cold re-prefills across pauses.
                    </p>
                  </div>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    {(
                      [
                        {
                          id: "short",
                          title: "Short (Default · 5m)",
                          desc: "Standard Anthropic 5-minute & OpenAI cache TTL.",
                        },
                        {
                          id: "long",
                          title: "Long (1h Extended)",
                          desc: "Extended 1h Anthropic / 24h OpenAI cache retention.",
                        },
                        {
                          id: "none",
                          title: "Disabled",
                          desc: "Do not request extended provider cache retention.",
                        },
                      ] as Array<{ id: CacheRetention; title: string; desc: string }>
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          void updatePreferences({ cacheRetention: opt.id })
                          toast.success(`Prompt cache retention set to ${opt.id}`)
                        }}
                        className={cn(
                          "rounded-xl border p-3 text-left transition-all space-y-1",
                          (settings.cacheRetention || "short") === opt.id
                            ? "border-primary bg-primary/10 ring-1 ring-primary/30"
                            : "border-border/80 hover:bg-muted/35"
                        )}
                      >
                        <div className="text-xs font-semibold">{opt.title}</div>
                        <p className="text-[11px] leading-relaxed text-muted-foreground">
                          {opt.desc}
                        </p>
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center justify-between gap-4 rounded-lg border border-border/70 bg-muted/25 px-3 py-2.5">
                    <div className="space-y-0.5">
                      <Label
                        htmlFor="idle-compaction"
                        className="cursor-pointer text-xs font-medium"
                      >
                        Idle Pre-Expiry Compaction
                      </Label>
                      <p className="text-[11px] text-muted-foreground">
                        Automatically compacts built-in Code threads above 70% context just before
                        cache TTL expires while input tokens are still cached.
                      </p>
                    </div>
                    <Switch
                      id="idle-compaction"
                      checked={Boolean(settings.idleCompactionEnabled)}
                      onCheckedChange={(checked) => {
                        void updatePreferences({ idleCompactionEnabled: checked })
                        toast.success(
                          checked
                            ? "Idle pre-expiry compaction enabled"
                            : "Idle pre-expiry compaction disabled"
                        )
                      }}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/** Floating Settings Modal mounted over the live blurred workspace. */
export function SettingsModal() {
  const open = useSettingsModalStore((s) => s.open)
  const activeTab = useSettingsModalStore((s) => s.activeTab)
  const focusAgentId = useSettingsModalStore((s) => s.focusAgentId)
  const setActiveTab = useSettingsModalStore((s) => s.setActiveTab)
  const closeSettings = useSettingsModalStore((s) => s.closeSettings)

  if (!open) return null

  return (
    <SettingsSurface
      mode="modal"
      initialTab={activeTab}
      focusAgentId={focusAgentId}
      onTabChange={setActiveTab}
      onClose={closeSettings}
    />
  )
}

/** Standalone /settings page rendering the exact same floating modal surface. */
export default function SettingsPage() {
  return <SettingsSurface mode="page" />
}
