"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cpu,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Search,
  Terminal,
  Trash2,
  X,
} from "lucide-react"
import { toast } from "sonner"
import { useChat } from "@/features/chat/use-chat"
import { formatAcpModelDisplayName, HYBRID_PROVIDER_FAMILIES } from "@/shared/providers/provider-families"
import { ProviderLogo } from "@/components/branding/provider-logo"
import { AgentAuthenticationSection } from "@/features/agents/authentication/agent-auth-section"
import { OpenCodeProvidersPanel } from "@/features/settings/providers/opencode-providers-panel"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { cn } from "@/lib/utils"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"
import type { ApiProviderMeta } from "@/features/settings/providers/provider-catalog"
import { HYBRID_API_META, STANDALONE_API_PROVIDERS } from "@/features/settings/providers/provider-catalog"

import { useProviderCatalog } from "@/features/settings/providers/use-provider-catalog"
import { useProviderCredentials } from "@/features/settings/providers/use-provider-credentials"
import { useAgentActions } from "@/features/agents/configuration/use-agent-actions"

interface ProvidersTabProps {
  active: boolean
  focusAgentId?: string | null
  scrollPaneRef: RefObject<HTMLDivElement | null>
}

interface ProviderItem {
  key: string
  id: string
  name: string
  kind: string
  card?: ApiProviderMeta
  agent?: ExternalAgentConfig
}

const PROVIDER_FIELD_CLASS = "h-[33px] min-w-0 rounded-[5px] text-xs border-[#333333] bg-[#1e1e1e]"
const PROVIDER_ACTION_CLASS = "h-[33px] shrink-0 rounded-[5px] text-xs"
const PROVIDER_STORAGE_NOTE =
  "API keys are stored locally in SQLite and shared with linked ACP agents in API-key mode."

const RATE_LIMIT_CONTROLS: Record<
  string,
  {
    id: string
    settingKey: "geminiFreeTier" | "nvidiaRateLimit"
    label: string
    description: string
    enabledToast: string
    disabledToast: string
  }
> = {
  gemini: {
    id: "gemini-free-tier",
    settingKey: "geminiFreeTier",
    label: "Limit to 5 requests per minute",
    description: "Paces Gemini API requests within Google's 5 RPM free quota.",
    enabledToast: "Gemini 5 RPM rate limiter enabled",
    disabledToast: "Gemini rate limiter disabled",
  },
  nvidia: {
    id: "nvidia-rate-limit",
    settingKey: "nvidiaRateLimit",
    label: "Limit to 40 requests per minute",
    description: "Paces NVIDIA NIM requests within NVIDIA's 40 RPM developer quota.",
    enabledToast: "NVIDIA NIM 40 RPM rate limiter enabled",
    disabledToast: "NVIDIA NIM rate limiter disabled",
  },
}

function isCliMissing(agent: ExternalAgentConfig) {
  return !agent.binaryDetected && !agent.authConfig?.serverUrl
}

function isAgentSignedIn(agent?: ExternalAgentConfig) {
  return Boolean(agent && agent.authStatus?.status === "authenticated" && !isCliMissing(agent))
}

function ProviderSymbol({ id }: { id: string }) {
  return (
    <span className="provider-symbol grid size-[30px] shrink-0 place-items-center rounded-[7px] bg-[#212121]">
      <ProviderLogo provider={id} size={18} className="size-[18px] grayscale brightness-[1.45]" />
    </span>
  )
}

export function ProvidersTab({ active, focusAgentId, scrollPaneRef }: ProvidersTabProps) {
  const { settings, externalAgents, refreshSettings, refreshExternalAgents, updatePreferences } = useChat(
    (state) => ({
      settings: state.settings,
      externalAgents: state.externalAgents,
      refreshSettings: state.refreshSettings,
      refreshExternalAgents: state.refreshExternalAgents,
      updatePreferences: state.updatePreferences,
    })
  )

  const [probingPassive, setProbingPassive] = useState(false)
  const [probingActiveId, setProbingActiveId] = useState<string | null>(null)
  const [savingId, setSavingId] = useState<string | null>(null)
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({})
  const [modelDrafts, setModelDrafts] = useState<Record<string, string>>({})
  const [secretDrafts, setSecretDrafts] = useState<Record<string, { key: string; value: string }>>({})
  const [openEnvAgents, setOpenEnvAgents] = useState<Record<string, boolean>>({})

  const [query, setQuery] = useState("")
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const detailHeadingRef = useRef<HTMLHeadingElement>(null)
  const listScrollTop = useRef(0)
  const originatingRowKey = useRef<string | null>(null)
  const requestedAgent = useRef<string | null>(null)
  const previousDetailKey = useRef<string | null>(null)
  const passiveScanInFlight = useRef(false)

  const rescan = useCallback(async () => {
    if (passiveScanInFlight.current) return
    passiveScanInFlight.current = true
    setProbingPassive(true)
    try {
      await refreshExternalAgents(true)
    } catch {
      toast.error("Failed to scan for installed coding agents")
    } finally {
      passiveScanInFlight.current = false
      setProbingPassive(false)
    }
  }, [refreshExternalAgents])

  useEffect(() => {
    void rescan()
  }, [rescan])

  const { agentByFamilyId, getProviderInfo, standaloneAgents, sharedOpenCodeProviderNames } =
    useProviderCatalog({ externalAgents, settings })

  const items: ProviderItem[] = [
    ...HYBRID_PROVIDER_FAMILIES.map((family) => {
      const card = HYBRID_API_META[family.apiProvider]
      const agent = agentByFamilyId.get(family.familyId)
      return {
        key: `family:${family.familyId}`,
        id: family.familyId,
        name: card.label,
        kind: agent ? `${agent.name} + API` : "Model API",
        card,
        agent,
      }
    }),
    ...standaloneAgents.map((agent) => ({
      key: `agent:${agent.id}`,
      id: agent.id,
      name: agent.name,
      kind: "Coding agent",
      agent,
    })),
    ...STANDALONE_API_PROVIDERS.map((card) => ({
      key: `api:${card.id}`,
      id: card.id,
      name: card.label,
      kind: card.id === "tavily" ? "Web search · Fallback" : "Model API",
      card,
    })),
  ]

  const detailKey = items.find((item) => item.key === selectedKey)?.key ?? null
  const focusTargetKey = focusAgentId
    ? (
        items.find((item) => item.agent?.id === focusAgentId) ??
        items.find((item) => item.id === focusAgentId)
      )?.key
    : undefined

  const focusDetail = useCallback(() => {
    if (scrollPaneRef.current) scrollPaneRef.current.scrollTop = 0
    detailHeadingRef.current?.focus({ preventScroll: true })
  }, [scrollPaneRef])

  useEffect(() => {
    if (!focusAgentId) {
      requestedAgent.current = null
      return
    }
    if (!active || !focusTargetKey || requestedAgent.current === focusAgentId) return

    requestedAgent.current = focusAgentId
    if (detailKey === focusTargetKey) {
      focusDetail()
      return
    }
    if (!detailKey) {
      listScrollTop.current = scrollPaneRef.current?.scrollTop ?? 0
      originatingRowKey.current = null
    }
    setSelectedKey(focusTargetKey)
  }, [active, detailKey, focusAgentId, focusDetail, focusTargetKey, scrollPaneRef])

  useLayoutEffect(() => {
    if (!active || previousDetailKey.current === detailKey) return

    previousDetailKey.current = detailKey
    if (detailKey) {
      focusDetail()
      return
    }

    if (scrollPaneRef.current) scrollPaneRef.current.scrollTop = listScrollTop.current
    const rowKey = originatingRowKey.current
    const row = rowKey
      ? listRef.current?.querySelector<HTMLButtonElement>(`[data-provider-key="${CSS.escape(rowKey)}"]`)
      : null
    const focusTarget = row ?? searchRef.current
    focusTarget?.focus({ preventScroll: true })
    // Credential changes can move the row into the other group while the detail is open.
    row?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [active, detailKey, focusDetail, scrollPaneRef])

  const openDetail = (key: string) => {
    listScrollTop.current = scrollPaneRef.current?.scrollTop ?? 0
    originatingRowKey.current = key
    setSelectedKey(key)
  }

  const { handleSaveKey, handleAddCustomModel, handleRemoveCustomModel, handleClearKey } =
    useProviderCredentials({
      refreshExternalAgents,
      keyDrafts,
      setSavingId,
      setKeyDrafts,
      refreshSettings,
      modelDrafts,
      getProviderInfo,
      setModelDrafts,
    })

  const {
    handleActiveProbe,
    handleToggleEnabled,
    handleAuthChanged,
    handleDeleteSecretEnv,
    handleSaveSecretEnv,
  } = useAgentActions({
    refreshExternalAgents,
    refreshSettings,
    setProbingActiveId,
    secretDrafts,
    setSecretDrafts,
  })

  const renderAcpAgentSection = (
    agent: ExternalAgentConfig,
    options: {
      visible: boolean
      hasSharedApiKey: boolean
      sharedApiKeyHint: string | null
    }
  ) => {
    const modelOpt = agent.advertisedConfigOptions?.find((o) => o.category === "model" || o.id === "model")
    const secretDraft = secretDrafts[agent.id] || { key: "", value: "" }
    const isProbing = probingActiveId === agent.id
    const envOpen = Boolean(openEnvAgents[agent.id])
    const cliMissing = isCliMissing(agent)
    const isSignedIn = isAgentSignedIn(agent)

    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2.5">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-[13px] font-medium [overflow-wrap:anywhere]">{agent.name} · ACP agent</h4>
              {agent.binaryDetected ? (
                <Badge variant="secondary" className="h-5 gap-1 rounded-md px-1.5 text-[11px] font-normal">
                  <CheckCircle2 className="size-3 text-[#9abbab]" />
                  <span title={agent.binaryVersion || undefined} className="max-w-[140px] truncate">
                    {agent.binaryVersion || "Detected"}
                  </span>
                </Badge>
              ) : (
                <Badge
                  variant="outline"
                  className="h-5 gap-1 rounded-md px-1.5 text-[11px] font-normal text-muted-foreground"
                >
                  <AlertCircle className="h-3 w-3" />
                  CLI not found
                </Badge>
              )}
              {isSignedIn && (
                <Badge className="h-5 rounded-md px-1.5 text-[11px] font-medium hover:bg-emerald-500/15 bg-[#202923] text-[#9abbab]">
                  Signed in
                </Badge>
              )}
            </div>
            <div className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
              <Terminal className="h-3 w-3 shrink-0 opacity-70" />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {agent.command} {agent.args.join(" ")}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isProbing || cliMissing}
              title={cliMissing ? `Install ${agent.name} CLI first` : undefined}
              onClick={() =>
                void handleActiveProbe(agent).catch(() => toast.error(`Probe failed for ${agent.name}`))
              }
              className={cn(PROVIDER_ACTION_CLASS, "gap-1.5")}
            >
              {isProbing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Cpu className="h-3.5 w-3.5" />}
              Test & Models
            </Button>
            <div
              className="flex items-center gap-2 rounded-[5px] border px-2.5 py-1 border-[#333333]"
              title={cliMissing && !agent.enabled ? `Install ${agent.name} CLI first to enable` : undefined}
            >
              <Label
                htmlFor={`enable-${agent.id}`}
                className={cn(
                  "text-[11px] text-muted-foreground",
                  cliMissing && !agent.enabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"
                )}
              >
                Enable
              </Label>
              <Switch
                id={`enable-${agent.id}`}
                checked={agent.enabled}
                disabled={cliMissing && !agent.enabled}
                onCheckedChange={(checked) => void handleToggleEnabled(agent, checked)}
              />
            </div>
          </div>
        </div>

        <AgentAuthenticationSection
          agent={agent}
          visible={options.visible}
          hasSharedApiKey={options.hasSharedApiKey}
          sharedApiKeyHint={options.sharedApiKeyHint}
          onAuthChanged={(succeeded) => handleAuthChanged(agent.id, Boolean(succeeded))}
        />

        {agent.authDriver === "opencode" && (
          <OpenCodeProvidersPanel
            binaryDetected={agent.binaryDetected}
            onChanged={() => handleAuthChanged()}
          />
        )}

        {modelOpt && modelOpt.options.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-[11px] text-muted-foreground">ACP Models:</span>
            {modelOpt.options.slice(0, 6).map((opt) => (
              <Badge
                key={opt.value}
                variant="outline"
                title={opt.value}
                className="min-h-5 max-w-full font-mono text-[10px] font-normal break-all"
              >
                {formatAcpModelDisplayName(opt.name, opt.value, agent.id, agent.authDriver)}
              </Badge>
            ))}
            {modelOpt.options.length > 6 && (
              <span className="text-[11px] text-muted-foreground">+{modelOpt.options.length - 6} more</span>
            )}
          </div>
        )}

        {/* Collapsible Advanced Secret Env Variables */}
        <div className="border-t pt-3 border-[#303030]">
          <button
            type="button"
            aria-expanded={envOpen}
            onClick={() => setOpenEnvAgents((prev) => ({ ...prev, [agent.id]: !prev[agent.id] }))}
            className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground hover:text-foreground transition-colors"
          >
            {envOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            <KeyRound className="h-3 w-3" />
            <span>Environment variables</span>
            {agent.secretEnvKeys.length > 0 && (
              <span className="rounded bg-muted px-1 py-px font-mono text-[10px]">
                {agent.secretEnvKeys.length}
              </span>
            )}
          </button>

          {envOpen && (
            <div className="mt-2 space-y-2">
              {agent.secretEnvKeys.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {agent.secretEnvKeys.map((k) => (
                    <Badge
                      key={k}
                      variant="secondary"
                      className="min-h-5 max-w-full gap-1.5 rounded-md font-mono text-[10px] font-normal break-all"
                    >
                      {k}=••••••
                      <button
                        type="button"
                        onClick={() => void handleDeleteSecretEnv(agent.id, k)}
                        className="text-muted-foreground hover:text-[#d8a5a3]"
                        title={`Remove ${k}`}
                      >
                        ×
                      </button>
                    </Badge>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                <Input
                  value={secretDraft.key}
                  onChange={(e) =>
                    setSecretDrafts((prev) => ({
                      ...prev,
                      [agent.id]: { ...secretDraft, key: e.target.value },
                    }))
                  }
                  aria-label="Environment variable name"
                  placeholder="ENV_VAR_NAME"
                  className={cn(PROVIDER_FIELD_CLASS, "w-40 font-mono")}
                />
                <Input
                  type="password"
                  value={secretDraft.value}
                  onChange={(e) =>
                    setSecretDrafts((prev) => ({
                      ...prev,
                      [agent.id]: { ...secretDraft, value: e.target.value },
                    }))
                  }
                  aria-label="Environment variable secret value"
                  placeholder="Secret value..."
                  autoComplete="off"
                  className={cn(PROVIDER_FIELD_CLASS, "flex-1 basis-32")}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className={PROVIDER_ACTION_CLASS}
                  onClick={() => void handleSaveSecretEnv(agent.id)}
                >
                  Save
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    )
  }

  const renderApiKeyBlock = (card: ApiProviderMeta) => {
    const info = getProviderInfo(card.id)
    return (
      <div className="space-y-2.5">
        <div className="flex items-center gap-2">
          <Input
            type="password"
            aria-label={info.hasKey ? "Replace API key" : "API key"}
            autoComplete="off"
            value={keyDrafts[card.id] || ""}
            onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [card.id]: e.target.value }))}
            placeholder={info.hasKey ? "Replace API key" : card.placeholder}
            className={cn(PROVIDER_FIELD_CLASS, "flex-1")}
          />
          <Button
            size="sm"
            onClick={() => void handleSaveKey(card.id)}
            disabled={savingId === card.id || !(keyDrafts[card.id] || "").trim()}
            className={cn(PROVIDER_ACTION_CLASS, "gap-1.5")}
          >
            <Save className="h-3.5 w-3.5" />
            Save
          </Button>
        </div>

        {RATE_LIMIT_CONTROLS[card.id] &&
          (() => {
            const rl = RATE_LIMIT_CONTROLS[card.id]
            return (
              <div className="flex items-center justify-between gap-4 border-t pt-2.5 border-[#303030]">
                <div className="space-y-0.5">
                  <Label htmlFor={rl.id} className="cursor-pointer text-xs font-medium">
                    {rl.label}
                  </Label>
                  <p className="text-[11px] text-muted-foreground">{rl.description}</p>
                </div>
                <Switch
                  id={rl.id}
                  checked={Boolean(settings[rl.settingKey])}
                  onCheckedChange={async (checked) => {
                    if (await updatePreferences({ [rl.settingKey]: checked })) {
                      toast.success(checked ? rl.enabledToast : rl.disabledToast)
                    }
                  }}
                />
              </div>
            )
          })()}

        {card.supportsCustomModels && (
          <div className="space-y-2 border-t pt-2.5 border-[#303030]">
            <Label htmlFor={`custom-model-${card.id}`} className="text-xs">
              Custom models
            </Label>
            <div className="flex items-center gap-1.5">
              <Input
                id={`custom-model-${card.id}`}
                value={modelDrafts[card.id] || ""}
                onChange={(e) =>
                  setModelDrafts((prev) => ({
                    ...prev,
                    [card.id]: e.target.value,
                  }))
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleAddCustomModel(card.id)
                }}
                placeholder={card.modelPlaceholder}
                className={cn(PROVIDER_FIELD_CLASS, "flex-1 font-mono")}
              />
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void handleAddCustomModel(card.id)}
                className={PROVIDER_ACTION_CLASS}
              >
                <Plus className="size-3.5" />
                Add
              </Button>
            </div>
            {info.models.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {info.models.map((m) => (
                  <span
                    key={m}
                    className="inline-flex max-w-full items-center gap-1.5 rounded-[5px] bg-muted px-2 py-0.5 font-mono text-[11px] [overflow-wrap:anywhere]"
                  >
                    <span className="min-w-0">{m}</span>
                    <button
                      type="button"
                      aria-label={`Remove model ${m}`}
                      onClick={() => void handleRemoveCustomModel(card.id, m)}
                      className="text-muted-foreground hover:text-[#d8a5a3]"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  const normalizedQuery = query.trim().toLowerCase()
  const matchingItems = items
    .map((item) => {
      const { agent, card } = item
      const signedIn = isAgentSignedIn(agent)
      const hasKey = Boolean(card && getProviderInfo(card.id).hasKey)
      const cliMissing = Boolean(agent && isCliMissing(agent))
      const context = [item.kind]
      if (cliMissing) context.push("CLI missing")
      if (agent && !agent.enabled) context.push("Disabled")
      const kind = context.join(" · ")
      const status = signedIn
        ? "Signed in"
        : hasKey
          ? "Key saved"
          : cliMissing && !card
            ? "CLI missing"
            : "Set up"
      return { ...item, kind, status, connected: signedIn || hasKey }
    })
    .filter((item) =>
      [item.name, item.kind, item.id, item.card?.description, item.agent?.name, item.agent?.kind].some(
        (value) => value?.toLowerCase().includes(normalizedQuery)
      )
    )

  const groups = [
    { name: "Connected", items: matchingItems.filter((item) => item.connected) },
    { name: "Available", items: matchingItems.filter((item) => !item.connected) },
  ].filter((group) => group.items.length > 0)

  return (
    <>
      <div ref={listRef} hidden={detailKey !== null} className="provider-page">
        <div className="flex items-center gap-[9px]">
          <div className="flex h-[35px] min-w-0 flex-1 items-center gap-[9px] rounded-[6px] border px-[11px] text-[var(--provider-quiet)] border-[#2e2e2e] bg-[#1c1c1c] focus-within:border-[#656565]">
            <Search className="size-3.5 shrink-0" aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              aria-label="Search providers"
              placeholder="Search providers"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="min-w-0 flex-1 bg-transparent text-[12.5px] text-foreground outline-none [&::-webkit-search-cancel-button]:hidden"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear provider search"
                onClick={() => {
                  setQuery("")
                  searchRef.current?.focus()
                }}
                className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            title="Scan for installed coding agents"
            disabled={probingPassive}
            aria-busy={probingPassive}
            onClick={() => void rescan()}
            className="h-[35px] shrink-0 gap-1.5 rounded-[6px] px-[13px] text-xs max-[500px]:px-[9px] border-[#303030] bg-[#202020] hover:bg-[#282828]"
          >
            <RefreshCw className={cn("size-3.5", probingPassive && "motion-safe:animate-spin")} />
            Rescan
          </Button>
        </div>
        <p className="mt-2 text-[11px] text-[var(--provider-quiet)]">{PROVIDER_STORAGE_NOTE}</p>

        {matchingItems.length === 0 ? (
          <p role="status" className="provider-empty py-14 text-center text-[var(--provider-quiet)]">
            No providers found
          </p>
        ) : (
          groups.map((group) => (
            <section key={group.name} className="mt-5">
              <h3 className="mb-1 flex items-center gap-2 border-b pb-2.5 text-xs font-medium text-foreground/80 border-[#292929]">
                {group.name}
                <span className="text-[11px] font-normal text-[var(--provider-quiet)]">
                  {group.items.length}
                </span>
              </h3>
              {group.items.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  data-provider-key={item.key}
                  onClick={() => openDetail(item.key)}
                  className="provider-row focus-visible:outline focus-visible:outline-offset-[-1px] focus-visible:outline-ring hover:bg-[#202020]"
                >
                  <ProviderSymbol id={item.id} />
                  <span className="provider-name min-w-0 text-[13px] font-medium tracking-[-0.012em] [overflow-wrap:anywhere]">
                    {item.name}
                  </span>
                  <span className="provider-kind min-w-0 text-xs text-[var(--provider-quiet)] [overflow-wrap:anywhere]">
                    {item.kind}
                  </span>
                  <span
                    className={cn(
                      "provider-status flex items-center justify-end gap-[7px] whitespace-nowrap text-xs",
                      item.connected
                        ? "provider-status-dot text-foreground/85"
                        : "text-[var(--provider-quiet)]"
                    )}
                  >
                    {item.status}
                  </span>
                  <ChevronRight
                    aria-hidden="true"
                    className="provider-chevron size-3.5 text-muted-foreground"
                  />
                </button>
              ))}
            </section>
          ))
        )}
      </div>

      {/* Hidden details keep agent sessions and OpenCode editor drafts mounted during navigation. */}
      {items.map(({ agent, card, id, key, name }) => {
        const selected = key === detailKey
        const info = card ? getProviderInfo(card.id) : null
        const sharedApiKeyHint = info?.hasKey
          ? info.keyPreview
          : agent?.authDriver === "opencode"
            ? sharedOpenCodeProviderNames.join(", ") || null
            : null
        const hasSharedApiKey = Boolean(info?.hasKey || sharedApiKeyHint)
        return (
          <div
            key={key}
            id={selected ? `settings-agent-${agent?.id ?? id}` : undefined}
            hidden={!selected}
            className="provider-page provider-detail"
          >
            <button
              type="button"
              onClick={() => setSelectedKey(null)}
              className="provider-back -ml-1 inline-flex min-h-7 items-center gap-1 rounded-[5px] px-1 text-xs text-[var(--provider-quiet)] hover:bg-muted hover:text-foreground"
            >
              <ChevronLeft className="size-3.5" aria-hidden="true" />
              All providers
            </button>
            <div className="mt-4 mb-5 flex items-start gap-3">
              <ProviderSymbol id={id} />
              <div className="min-w-0 space-y-1">
                <h3
                  ref={selected ? detailHeadingRef : undefined}
                  tabIndex={-1}
                  className="text-[17px] font-medium tracking-tight [overflow-wrap:anywhere]"
                >
                  {name}
                </h3>
                <p className="text-xs leading-normal text-[var(--provider-quiet)] [overflow-wrap:anywhere]">
                  {card?.description ?? `${name} runs as an external ACP coding agent in Code.`}
                </p>
              </div>
            </div>

            {card && info && (
              <section className="key-form space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="mr-auto font-medium">{agent ? "Shared API key" : "API key"}</h4>
                  {info.hasKey && (
                    <>
                      <span className="inline-flex items-center gap-1 rounded px-2 py-0.5 font-mono text-[11px] bg-[#202923] text-[#9abbab]">
                        <CheckCircle2 className="size-3" />
                        {info.keyPreview}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => void handleClearKey(card.id)}
                        className="h-7 px-2 text-xs text-muted-foreground hover:text-[#d8a5a3]"
                      >
                        Clear
                      </Button>
                    </>
                  )}
                </div>
                {renderApiKeyBlock(card)}
                <p className="text-[11px] text-[var(--provider-quiet)]">{PROVIDER_STORAGE_NOTE}</p>
              </section>
            )}

            {agent && (
              <section
                key={agent.id}
                className={cn("agent-form", card && "mt-5 border-t pt-5 border-[#303030]")}
              >
                {renderAcpAgentSection(agent, {
                  visible: active && selected,
                  hasSharedApiKey,
                  sharedApiKeyHint,
                })}
              </section>
            )}
          </div>
        )
      })}
    </>
  )
}
