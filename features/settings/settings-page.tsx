"use client"

import { useCallback, useEffect, useId, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import {
  Clock,
  Cpu,
  Download,
  FileText,
  FolderOpen,
  HardDrive,
  KeyRound,
  Save,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { BrandMark } from "@/components/branding/brand-mark"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Progress } from "@/components/ui/progress"
import { Switch } from "@/components/ui/switch"
import { useChat } from "@/features/chat/use-chat"
import { ProvidersTab } from "@/features/settings/providers/providers-tab"
import { useSettingsModalStore, type SettingsTabId } from "@/features/settings/settings-modal-store"
import type { ApprovalPolicy, CacheRetention } from "@/shared/contracts/agents/configuration"
import type { AttachmentReadMode } from "@/shared/contracts/settings"
import { cn } from "@/lib/utils"

const NAV_ITEMS: Array<{
  id: SettingsTabId
  label: string
  description: string
  icon: typeof KeyRound
}> = [
  {
    id: "providers",
    label: "Providers",
    description: "Configure shared API keys, subscription sign-ins, and external ACP coding agents.",
    icon: KeyRound,
  },
  {
    id: "ollama",
    label: "Local Models",
    description: "Manage your local Ollama endpoint, context window, and downloaded models.",
    icon: HardDrive,
  },
  {
    id: "workspace",
    label: "Workspace & Cache",
    description: "Default project sandbox, tool permissions, and prompt cache retention.",
    icon: SlidersHorizontal,
  },
]

const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434"
const SECTION_CLASS = "space-y-3 border-t py-5 first:border-t-0 first:pt-1.5 border-[#2b2b2b]"
const FIELD_CLASS = "h-9 min-w-0 rounded-[6px] text-xs border-[#303030] bg-[#1c1c1c]"
const ACTION_CLASS =
  "h-9 shrink-0 gap-1.5 rounded-[6px] px-3 text-xs border-[#383838] bg-[#282828] text-[#eeeeee] enabled:hover:bg-[#333333]"

interface SettingsChoice<Value extends string> {
  id: Value
  title: string
  description: string
}

const APPROVAL_CHOICES: SettingsChoice<ApprovalPolicy>[] = [
  { id: "ask", title: "Ask first", description: "Allow reads. Ask before writes, edits and commands." },
  { id: "auto-edits", title: "Allow edits", description: "Allow file edits. Ask before shell commands." },
  {
    id: "auto-all",
    title: "Full auto",
    description: "Run workspace tools without confirmation inside the existing sandbox.",
  },
]

const CACHE_CHOICES: SettingsChoice<CacheRetention>[] = [
  { id: "short", title: "Standard", description: "Default · 5 min on Anthropic · OpenAI default" },
  { id: "long", title: "Extended", description: "1 hour on Anthropic · 24 hours on OpenAI" },
  {
    id: "none",
    title: "Disabled",
    description: "Don't request extended retention (provider caching may still apply).",
  },
]

const ATTACHMENT_READ_MODE_CHOICES: SettingsChoice<AttachmentReadMode>[] = [
  {
    id: "auto",
    title: "Auto (Recommended)",
    description: "Direct retrieval for Ollama; document tools for all other providers.",
  },
  {
    id: "tools",
    title: "Tools",
    description: "Always use document tools (including Ollama).",
  },
  {
    id: "direct",
    title: "Direct",
    description: "Always pre-fetch matching pages into the prompt.",
  },
]

function SettingsFormHeading({
  icon: Icon,
  title,
  description,
}: {
  icon: typeof KeyRound
  title: string
  description?: string
}) {
  return (
    <div className="min-w-0 space-y-1">
      <h3 className="flex items-center gap-[9px] text-sm font-medium">
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        {title}
      </h3>
      {description && (
        <p className="text-xs leading-normal text-muted-foreground [overflow-wrap:anywhere]">{description}</p>
      )}
    </div>
  )
}

function SettingsChoices<Value extends string>({
  label,
  choices,
  value,
  onSelect,
}: {
  label: string
  choices: SettingsChoice<Value>[]
  value: NoInfer<Value> | undefined
  onSelect: (value: NoInfer<Value>) => void
}) {
  return (
    <div role="group" aria-label={label} className="space-y-0.5">
      {choices.map((choice) => (
        <button
          key={choice.id}
          type="button"
          aria-pressed={value === choice.id}
          onClick={() => onSelect(choice.id)}
          className="settings-choice-row w-full hover:bg-[#1c1c1c] aria-pressed:bg-[#242424]"
        >
          <span className="text-[13px] font-medium text-foreground">{choice.title}</span>
          <span data-choice-desc="" className="text-[11.5px] text-muted-foreground">
            {choice.description}
          </span>
        </button>
      ))}
    </div>
  )
}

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
  const { settings, externalAgents, updatePreferences } = useChat((state) => ({
    settings: state.settings,
    externalAgents: state.externalAgents,
    updatePreferences: state.updatePreferences,
  }))
  const router = useRouter()

  const [localTab, setLocalTab] = useState<SettingsTabId>(initialTab || "providers")
  const activeTab: SettingsTabId = mode === "modal" && initialTab ? initialTab : localTab
  const setActiveTab = useCallback(
    (tab: SettingsTabId) => {
      setLocalTab(tab)
      onTabChange?.(tab)
    },
    [onTabChange]
  )
  const descriptionId = useId()
  const scrollPaneRef = useRef<HTMLDivElement>(null)
  const [hasVisitedProviders, setHasVisitedProviders] = useState(activeTab === "providers")
  const [ollamaUrlDraft, setOllamaUrlDraft] = useState<string | null>(null)
  const [workspaceDraft, setWorkspaceDraft] = useState<string | null>(null)
  const ollamaUrl = ollamaUrlDraft ?? (settings.ollamaBaseUrl || DEFAULT_OLLAMA_URL)
  const defaultWorkspace = workspaceDraft ?? (settings.defaultWorkspace || "")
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
  }, [initialTab, mode, setActiveTab])

  useEffect(() => {
    if (scrollPaneRef.current) scrollPaneRef.current.scrollTop = 0
    if (activeTab === "providers") setHasVisitedProviders(true)
  }, [activeTab])

  const handleClose = useCallback(() => {
    if (onClose) onClose()
    else router.push("/")
  }, [onClose, router])

  // Close on Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        // Don't close outer modal if an inner Radix Dialog is open
        if (document.querySelector('[role="dialog"][data-state="open"]')) return
        e.preventDefault()
        handleClose()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [handleClose])

  const configuredProvidersCount = settings.providers.filter((p) => p.hasKey).length
  const enabledAgentsCount = externalAgents.filter((a) => a.enabled).length
  const totalActiveProvidersCount = configuredProvidersCount + enabledAgentsCount

  const handleSaveOllamaUrl = async () => {
    setSavingId("ollama")
    try {
      const saved = await updatePreferences({ ollamaBaseUrl: ollamaUrl.trim() || DEFAULT_OLLAMA_URL })
      if (saved) {
        setOllamaUrlDraft((current) => (current === ollamaUrlDraft ? null : current))
        toast.success("Ollama URL saved")
      }
    } finally {
      setSavingId(null)
    }
  }

  const handleSaveWorkspace = async () => {
    const trimmed = defaultWorkspace.trim()
    if (!trimmed) return
    try {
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
      if (await updatePreferences({ defaultWorkspace: validPath })) {
        setWorkspaceDraft((current) => (current === workspaceDraft ? null : current))
        toast.success("Default workspace updated")
      }
    } catch {
      toast.error("Could not validate the default workspace path")
    }
  }

  const handlePullModel = async () => {
    if (isPulling || !pullModelName.trim()) return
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
  const providersCountLabel = `${configuredProvidersCount} saved API keys + ${enabledAgentsCount} enabled agents`

  const renderCategories = (mobile: boolean) =>
    NAV_ITEMS.map((item) => {
      const Icon = item.icon
      const active = activeTab === item.id
      return (
        <button
          key={item.id}
          type="button"
          aria-current={active ? "true" : undefined}
          onClick={() => setActiveTab(item.id)}
          className={cn(
            "flex h-[34px] items-center rounded-[6px] transition-colors",
            mobile
              ? "gap-1.5 whitespace-nowrap px-2.5 text-xs max-[500px]:gap-1 max-[500px]:px-1 max-[500px]:text-[11px]"
              : "w-full gap-2.5 px-2.5 text-left text-[13px]",
            active
              ? "bg-sidebar-row-active font-medium text-sidebar-foreground"
              : "hover:bg-sidebar-row-hover hover:text-sidebar-foreground text-[#a0a0a0]"
          )}
        >
          <Icon
            aria-hidden="true"
            className={cn("size-4 shrink-0", !active && "text-icon-muted", mobile && "max-[500px]:hidden")}
          />
          <span>{item.label}</span>
          {item.id === "providers" && (
            <span
              title={providersCountLabel}
              className="ml-auto rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground max-[500px]:px-1"
            >
              <span aria-hidden="true">{totalActiveProvidersCount}</span>
              <span className="sr-only">{providersCountLabel}</span>
            </span>
          )}
        </button>
      )
    })

  return (
    <div
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose()
      }}
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:px-6 bg-black/65 backdrop-blur-none"
    >
      <div
        role="region"
        aria-label="Settings"
        aria-describedby={descriptionId}
        className="relative flex h-[94dvh] w-full max-w-[910px] flex-col overflow-hidden rounded-[9px] border md:h-[min(90vh,748px)] md:flex-row border-[#303030] bg-[#141414] shadow-none backdrop-blur-none"
      >
        <aside className="hidden w-[205px] shrink-0 flex-col border-r px-3 py-4 select-none md:flex border-[#272727] bg-[#111111]">
          <div className="mb-5 flex h-7 items-center gap-2 px-2">
            <BrandMark decorative />
            <span className="text-sm font-semibold tracking-tight text-sidebar-foreground">Settings</span>
          </div>
          <nav aria-label="Settings categories" className="space-y-0.5">
            {renderCategories(false)}
          </nav>
          <div className="mt-auto flex items-center justify-between px-2 pt-2.5 text-[11px] text-sidebar-muted-foreground">
            <span>In-Flo Desktop</span>
            <kbd className="rounded border border-border/80 bg-background/70 px-1.5 py-0.5 font-mono text-[10px]">
              Esc
            </kbd>
          </div>
        </aside>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <nav
            aria-label="Settings categories"
            className="flex shrink-0 items-center gap-1 border-b px-3 py-2 max-[500px]:justify-around max-[500px]:gap-0 max-[500px]:px-1.5 md:hidden border-[#272727] bg-[#111111]"
          >
            {renderCategories(true)}
          </nav>
          <header className="flex h-[49px] shrink-0 items-center justify-between gap-2 px-3.5 pt-1.5 md:h-16 md:px-7 md:pt-2.5 md:pr-5">
            <h2 className="min-w-0 truncate text-[20px] font-medium tracking-[-0.035em] text-foreground">
              {currentNav.label}
            </h2>
            <p id={descriptionId} className="sr-only">
              {currentNav.description}
            </p>
            <button
              type="button"
              onClick={handleClose}
              aria-label="Close settings"
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          </header>

          <div
            ref={scrollPaneRef}
            data-settings-scroll-pane=""
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 pt-2 pb-5 md:px-7 md:pt-2.5 md:pb-6"
          >
            {(hasVisitedProviders || activeTab === "providers") && (
              <div hidden={activeTab !== "providers"}>
                <ProvidersTab
                  active={activeTab === "providers"}
                  focusAgentId={focusAgentId}
                  scrollPaneRef={scrollPaneRef}
                />
              </div>
            )}

            {activeTab === "ollama" && (
              <div className="settings-form">
                <section className={SECTION_CLASS}>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <SettingsFormHeading
                      icon={Server}
                      title="Ollama server"
                      description="Detects streaming, reasoning, and native tool support automatically."
                    />
                    <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-[5px] px-2 py-1 text-[11px] bg-[#222222] text-[#bbbbbb]">
                      <span aria-hidden="true" className="size-[5px] rounded-full bg-[#98bca9]" />
                      Auto-detected
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      aria-label="Ollama server URL"
                      value={ollamaUrl}
                      onChange={(e) => setOllamaUrlDraft(e.target.value)}
                      placeholder={DEFAULT_OLLAMA_URL}
                      className={cn(FIELD_CLASS, "flex-1 font-mono")}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void handleSaveOllamaUrl()}
                      disabled={savingId === "ollama"}
                      className={ACTION_CLASS}
                    >
                      <Save className="size-3.5" />
                      Save
                    </Button>
                  </div>
                </section>

                <section className={SECTION_CLASS}>
                  <SettingsFormHeading
                    icon={Cpu}
                    title="Context window"
                    description="Token limit per request (num_ctx), capped to each model's maximum. Keeps KV cache warm across turns."
                  />
                  <div
                    role="group"
                    aria-label="Context window"
                    className="grid grid-cols-5 gap-[3px] rounded-[7px] border p-[3px] border-[#2d2d2d] bg-[#1c1c1c]"
                  >
                    {[8192, 16384, 32768, 65536, 131072].map((ctx) => (
                      <button
                        key={ctx}
                        type="button"
                        aria-pressed={(settings.ollamaNumCtx || 32768) === ctx}
                        className="h-[30px] min-w-0 rounded-[4px] text-xs font-medium text-muted-foreground hover:text-foreground aria-pressed:bg-[#393939] aria-pressed:text-white"
                        onClick={async () => {
                          if (await updatePreferences({ ollamaNumCtx: ctx })) {
                            toast.success(`Ollama context window set to ${ctx / 1024}K tokens`)
                          }
                        }}
                      >
                        {ctx / 1024}K
                      </button>
                    ))}
                  </div>
                </section>

                <section className={SECTION_CLASS}>
                  <SettingsFormHeading
                    icon={Download}
                    title="Download model"
                    description={`Destination · ${ollamaUrl}`}
                  />
                  <form
                    className="flex items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault()
                      void handlePullModel()
                    }}
                  >
                    <Input
                      type="text"
                      aria-label="Model name"
                      value={pullModelName}
                      onChange={(e) => setPullModelName(e.target.value)}
                      placeholder="Model name, e.g. qwen3:8b"
                      className={cn(FIELD_CLASS, "flex-1")}
                      disabled={isPulling}
                    />
                    <Button
                      type="submit"
                      size="sm"
                      variant="outline"
                      disabled={isPulling || !pullModelName.trim()}
                      className={cn(ACTION_CLASS, "max-[500px]:[&_svg]:hidden")}
                    >
                      <Download className="size-3.5" />
                      {isPulling ? "Downloading…" : "Download"}
                    </Button>
                  </form>
                  {isPulling && (
                    <div className="space-y-1.5 pt-1">
                      <Progress value={pullProgress} aria-label="Model download progress" />
                      <p className="text-center text-xs text-muted-foreground [overflow-wrap:anywhere]">
                        {pullStatus} ({pullProgress}%)
                      </p>
                    </div>
                  )}
                </section>
              </div>
            )}

            {activeTab === "workspace" && (
              <div className="settings-form">
                <section className={SECTION_CLASS}>
                  <SettingsFormHeading
                    icon={FolderOpen}
                    title="Default folder"
                    description="File and terminal access stays strictly inside the active workspace."
                  />
                  <div
                    data-settings-field-row={hasNativePicker ? "with-browse" : "default"}
                    className="flex items-center gap-2"
                  >
                    <Input
                      aria-label="Default workspace folder"
                      value={defaultWorkspace}
                      onChange={(e) => setWorkspaceDraft(e.target.value)}
                      placeholder="D:\Projects\..."
                      className={cn(FIELD_CLASS, "basis-0 grow font-mono")}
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
                          if (picked) setWorkspaceDraft(picked)
                        }}
                        className={ACTION_CLASS}
                      >
                        <FolderOpen className="size-3.5" />
                        Browse
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void handleSaveWorkspace()}
                      className={ACTION_CLASS}
                    >
                      <Save className="size-3.5" />
                      Save
                    </Button>
                  </div>
                </section>

                <section className={SECTION_CLASS}>
                  <SettingsFormHeading icon={ShieldCheck} title="Tool permissions" />
                  <SettingsChoices
                    label="Tool permissions"
                    choices={APPROVAL_CHOICES}
                    value={settings.approvalPolicy}
                    onSelect={(approvalPolicy) => void updatePreferences({ approvalPolicy })}
                  />
                </section>

                <section className={SECTION_CLASS}>
                  <SettingsFormHeading
                    icon={FileText}
                    title="Document reading mode"
                    description="Controls how the built-in agent reads documents attached to a conversation."
                  />
                  <SettingsChoices
                    label="Document reading mode"
                    choices={ATTACHMENT_READ_MODE_CHOICES}
                    value={settings.attachmentReadMode || "auto"}
                    onSelect={async (attachmentReadMode) => {
                      if (await updatePreferences({ attachmentReadMode })) {
                        toast.success(`Document reading mode set to ${attachmentReadMode}`)
                      }
                    }}
                  />
                </section>

                <section className={SECTION_CLASS}>
                  <SettingsFormHeading
                    icon={Clock}
                    title="Prompt cache"
                    description="Retention for the built-in Code agent."
                  />
                  <SettingsChoices
                    label="Prompt cache"
                    choices={CACHE_CHOICES}
                    value={settings.cacheRetention || "short"}
                    onSelect={async (cacheRetention) => {
                      if (await updatePreferences({ cacheRetention })) {
                        toast.success(`Prompt cache retention set to ${cacheRetention}`)
                      }
                    }}
                  />
                  <div
                    data-idle-compaction-row=""
                    className="mt-5 flex items-center justify-between gap-4 border-t pt-[18px] border-[#2b2b2b]"
                  >
                    <div className="min-w-0 space-y-1">
                      <Label htmlFor="idle-compaction" className="cursor-pointer text-[13px] font-medium">
                        Compact idle threads
                      </Label>
                      <p className="text-xs text-muted-foreground">
                        Automatically compacts idle built-in Code threads above 70% context just before cache
                        expiry.
                      </p>
                    </div>
                    <Switch
                      id="idle-compaction"
                      checked={Boolean(settings.idleCompactionEnabled)}
                      onCheckedChange={async (checked) => {
                        if (await updatePreferences({ idleCompactionEnabled: checked })) {
                          toast.success(
                            checked
                              ? "Idle pre-expiry compaction enabled"
                              : "Idle pre-expiry compaction disabled"
                          )
                        }
                      }}
                    />
                  </div>
                </section>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/** Floating Settings Modal mounted over the live workspace. */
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
