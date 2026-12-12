"use client"

import { useEffect, useState } from "react"
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Terminal,
  Trash2,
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
  focusAgentId?: string | null
}

export function ProvidersTab({ focusAgentId }: ProvidersTabProps) {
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

  useEffect(() => {
    setProbingPassive(true)
    void refreshExternalAgents(true).finally(() => setProbingPassive(false))
  }, [refreshExternalAgents])

  useEffect(() => {
    if (!focusAgentId) return
    const el = document.getElementById(`settings-agent-${focusAgentId}`)
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" })
    }
  }, [focusAgentId, externalAgents.length])

  const { agentByFamilyId, getProviderInfo, standaloneAgents, sharedOpenCodeProviderNames } =
    useProviderCatalog({ externalAgents, settings })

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
      nested?: boolean
      hasSharedApiKey: boolean
      sharedApiKeyHint: string | null
    }
  ) => {
    const modelOpt = agent.advertisedConfigOptions?.find((o) => o.category === "model" || o.id === "model")
    const secretDraft = secretDrafts[agent.id] || { key: "", value: "" }
    const isProbing = probingActiveId === agent.id
    const envOpen = Boolean(openEnvAgents[agent.id])
    const cliMissing = !agent.binaryDetected && !agent.authConfig?.serverUrl
    const isSignedIn = agent.authStatus?.status === "authenticated" && !cliMissing

    return (
      <div
        className={cn(
          "space-y-3",
          options.nested ? "rounded-xl border border-border/70 bg-muted/20 p-3.5" : ""
        )}
      >
        <div className="flex flex-wrap items-start justify-between gap-2.5">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              {!options.nested && (
                <ProviderLogo provider={agent.id} size={18} className="h-[18px] w-[18px]" />
              )}
              <span className={cn("font-semibold tracking-tight", options.nested ? "text-xs" : "text-sm")}>
                {options.nested ? `${agent.name} — ACP Agent` : agent.name}
              </span>
              {agent.binaryDetected ? (
                <Badge variant="secondary" className="h-5 gap-1 rounded-md px-1.5 text-[11px] font-normal">
                  <CheckCircle2 className="h-3 w-3 text-emerald-500" />
                  <span className="max-w-[140px] truncate">{agent.binaryVersion || "Detected"}</span>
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
                <Badge className="h-5 rounded-md bg-emerald-500/15 px-1.5 text-[11px] font-medium text-emerald-600 hover:bg-emerald-500/20 dark:text-emerald-400">
                  Signed in
                </Badge>
              )}
            </div>
            <div className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
              <Terminal className="h-3 w-3 shrink-0 opacity-70" />
              <span className="truncate">
                {agent.command} {agent.args.join(" ")}
              </span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isProbing || cliMissing}
              title={cliMissing ? `Install ${agent.name} CLI first` : undefined}
              onClick={() => void handleActiveProbe(agent)}
              className="h-7 gap-1.5 rounded-lg text-xs"
            >
              {isProbing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Cpu className="h-3.5 w-3.5" />}
              Test & Models
            </Button>
            <div
              className="flex items-center gap-2 rounded-lg border border-border/60 bg-background/60 px-2.5 py-1"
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
                className="h-5 rounded-md font-mono text-[10px] font-normal"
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
        <div className="border-t border-border/50 pt-2">
          <button
            type="button"
            onClick={() => setOpenEnvAgents((prev) => ({ ...prev, [agent.id]: !prev[agent.id] }))}
            className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground hover:text-foreground transition-colors"
          >
            {envOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            <KeyRound className="h-3 w-3" />
            <span>Advanced env vars</span>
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
                      className="h-5 gap-1.5 rounded-md font-mono text-[10px] font-normal"
                    >
                      {k}=••••••
                      <button
                        type="button"
                        onClick={() => void handleDeleteSecretEnv(agent.id, k)}
                        className="text-muted-foreground hover:text-destructive"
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
                  placeholder="ENV_VAR_NAME"
                  className="h-7 w-40 rounded-lg font-mono text-xs"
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
                  placeholder="Secret value..."
                  autoComplete="off"
                  className="h-7 min-w-[160px] flex-1 rounded-lg text-xs"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-7 rounded-lg px-2.5 text-xs"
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
            value={keyDrafts[card.id] || ""}
            onChange={(e) => setKeyDrafts((prev) => ({ ...prev, [card.id]: e.target.value }))}
            placeholder={info.hasKey ? "Enter new API key to replace saved key..." : card.placeholder}
            className="h-8 flex-1 rounded-lg text-xs"
          />
          <Button
            size="sm"
            onClick={() => void handleSaveKey(card.id)}
            disabled={savingId === card.id || !(keyDrafts[card.id] || "").trim()}
            className="h-8 shrink-0 gap-1.5 rounded-lg px-3 text-xs"
          >
            <Save className="h-3.5 w-3.5" />
            Save
          </Button>
        </div>

        {card.id === "gemini" && (
          <div className="flex items-center justify-between gap-4 rounded-lg border border-border/70 bg-muted/25 px-3 py-2">
            <div className="space-y-0.5">
              <Label htmlFor="gemini-free-tier" className="cursor-pointer text-xs font-medium">
                Free Tier Rate Limit (5 RPM)
              </Label>
              <p className="text-[11px] text-muted-foreground">
                Paces Gemini API requests within Google&apos;s 5 RPM free quota.
              </p>
            </div>
            <Switch
              id="gemini-free-tier"
              checked={Boolean(settings.geminiFreeTier)}
              onCheckedChange={(checked) => {
                void updatePreferences({ geminiFreeTier: checked })
                toast.success(checked ? "Gemini 5 RPM rate limiter enabled" : "Gemini rate limiter disabled")
              }}
            />
          </div>
        )}

        {card.id === "nvidia" && (
          <div className="flex items-center justify-between gap-4 rounded-lg border border-border/70 bg-muted/25 px-3 py-2">
            <div className="space-y-0.5">
              <Label htmlFor="nvidia-rate-limit" className="cursor-pointer text-xs font-medium">
                Free Tier Rate Limit (40 RPM)
              </Label>
              <p className="text-[11px] text-muted-foreground">
                Paces NVIDIA NIM requests within NVIDIA&apos;s 40 RPM developer quota.
              </p>
            </div>
            <Switch
              id="nvidia-rate-limit"
              checked={Boolean(settings.nvidiaRateLimit)}
              onCheckedChange={(checked) => {
                void updatePreferences({ nvidiaRateLimit: checked })
                toast.success(
                  checked ? "NVIDIA NIM 40 RPM rate limiter enabled" : "NVIDIA NIM rate limiter disabled"
                )
              }}
            />
          </div>
        )}

        {card.supportsCustomModels && (
          <div className="space-y-2 border-t border-border/60 pt-2.5">
            <Label className="text-[11px] text-muted-foreground">Custom API Models</Label>
            <div className="flex items-center gap-1.5">
              <Input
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
                className="h-7 flex-1 rounded-lg font-mono text-xs"
              />
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void handleAddCustomModel(card.id)}
                className="h-7 rounded-lg px-2.5 text-xs"
              >
                <Plus className="h-3.5 w-3.5" />
              </Button>
            </div>
            {info.models.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {info.models.map((m) => (
                  <span
                    key={m}
                    className="inline-flex items-center gap-1.5 rounded-md bg-muted px-2 py-0.5 font-mono text-[11px]"
                  >
                    {m}
                    <button
                      type="button"
                      onClick={() => void handleRemoveCustomModel(card.id, m)}
                      className="text-muted-foreground hover:text-destructive"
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

  return (
    <div className="space-y-5">
      {/* Top Banner & Re-scan CLIs */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/25 px-3.5 py-2.5">
        <p className="text-xs text-muted-foreground">
          Manage API keys and CLI coding agents together. Keys saved here are stored locally in SQLite and
          automatically shared with their linked ACP agents when using API-key mode.
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={probingPassive}
          onClick={() => {
            setProbingPassive(true)
            void refreshExternalAgents(true).finally(() => setProbingPassive(false))
          }}
          className="h-7 shrink-0 gap-1.5 rounded-lg text-xs"
        >
          <RefreshCw className={`h-3 w-3 ${probingPassive ? "animate-spin" : ""}`} />
          Re-scan CLIs
        </Button>
      </div>

      {/* Tier 1: Flagship Hybrid Providers (API + ACP Agent in one card) */}
      <div className="space-y-3">
        {HYBRID_PROVIDER_FAMILIES.map((family) => {
          const card = HYBRID_API_META[family.apiProvider]
          const info = getProviderInfo(card.id)
          const agent = agentByFamilyId.get(family.familyId) ?? null
          const isFocused = Boolean(focusAgentId && agent && focusAgentId === agent.id)

          return (
            <div
              key={family.familyId}
              id={agent ? `settings-agent-${agent.id}` : `settings-provider-${family.familyId}`}
              className={cn(
                "rounded-xl border border-border/80 bg-background/60 p-4 transition-all space-y-3.5",
                isFocused && "border-primary/60 ring-2 ring-primary/20"
              )}
            >
              {/* Card Header */}
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex items-start gap-2.5 min-w-0">
                  <span className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/50">
                    <ProviderLogo provider={family.familyId} size={16} className="h-4 w-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold tracking-tight">{card.label}</h3>
                      {agent && (
                        <Badge
                          variant="outline"
                          className="h-5 rounded-md px-1.5 text-[10px] font-normal text-muted-foreground"
                        >
                          API + {agent.name} ACP
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">{card.description}</p>
                  </div>
                </div>

                {info.hasKey && (
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-600 dark:text-emerald-400">
                      <CheckCircle2 className="h-3 w-3" />
                      {info.keyPreview}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void handleClearKey(card.id)}
                      className="h-6 px-2 text-xs text-muted-foreground hover:text-destructive"
                    >
                      Clear
                    </Button>
                  </div>
                )}
              </div>

              {/* Shared API Key Section */}
              {renderApiKeyBlock(card)}

              {/* Embedded ACP Agent Section */}
              {agent &&
                renderAcpAgentSection(agent, {
                  nested: true,
                  hasSharedApiKey: info.hasKey,
                  sharedApiKeyHint: info.hasKey ? info.keyPreview : null,
                })}
            </div>
          )
        })}
      </div>

      {/* Tier 2: Standalone ACP Coding Agents (OpenCode & custom ACP agents) */}
      {standaloneAgents.length > 0 && (
        <div className="space-y-2.5">
          <div className="px-0.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Multi-Provider Coding Agents (ACP)
          </div>
          <div className="space-y-3">
            {standaloneAgents.map((agent) => {
              const isFocused = focusAgentId === agent.id
              const isOpenCode = agent.authDriver === "opencode"
              return (
                <div
                  key={agent.id}
                  id={`settings-agent-${agent.id}`}
                  className={cn(
                    "rounded-xl border border-border/80 bg-background/60 p-4 transition-all",
                    isFocused && "border-primary/60 ring-2 ring-primary/20"
                  )}
                >
                  {renderAcpAgentSection(agent, {
                    nested: false,
                    hasSharedApiKey: isOpenCode && sharedOpenCodeProviderNames.length > 0,
                    sharedApiKeyHint:
                      isOpenCode && sharedOpenCodeProviderNames.length > 0
                        ? sharedOpenCodeProviderNames.join(", ")
                        : null,
                  })}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Tier 3: Additional API Providers */}
      <div className="space-y-2.5">
        <div className="px-0.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          API Providers & Services
        </div>
        <div className="space-y-3">
          {STANDALONE_API_PROVIDERS.map((card) => {
            const info = getProviderInfo(card.id)
            return (
              <div
                key={card.id}
                className="rounded-xl border border-border/80 bg-background/60 p-4 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <span className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border/70 bg-muted/50">
                      <ProviderLogo provider={card.id} size={14} className="h-3.5 w-3.5" />
                    </span>
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold">{card.label}</h3>
                      <p className="text-xs text-muted-foreground">{card.description}</p>
                    </div>
                  </div>
                  {info.hasKey && (
                    <div className="flex items-center gap-2">
                      <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="h-3 w-3" />
                        {info.keyPreview}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void handleClearKey(card.id)}
                        className="h-6 px-2 text-xs text-muted-foreground hover:text-destructive"
                      >
                        Clear
                      </Button>
                    </div>
                  )}
                </div>

                {renderApiKeyBlock(card)}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
