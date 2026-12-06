"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  CheckCircle2,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Search,
  Trash2,
  X,
} from "lucide-react"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"

export interface OpenCodeKeyFormField {
  key: string
  title: string
  required: boolean
  placeholder?: string
}

export interface OpenCodeKeyCredential {
  id: string
  label: string
}

export interface OpenCodeCatalogProvider {
  id: string
  name: string
  keyLabel: string
  envVars: string[]
  formFields: OpenCodeKeyFormField[]
  credentials: OpenCodeKeyCredential[]
}

interface OpenCodeProvidersPanelProps {
  binaryDetected?: boolean
  onChanged: () => void
}

const QUICK_PICK_IDS = [
  "deepseek",
  "xai",
  "mistral",
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "groq",
  "moonshotai",
  "fireworks-ai",
  "togetherai",
  "perplexity",
]

export function OpenCodeProvidersPanel({
  binaryDetected = false,
  onChanged,
}: OpenCodeProvidersPanelProps) {
  const [providers, setProviders] = useState<OpenCodeCatalogProvider[]>([])
  const [cliAvailable, setCliAvailable] = useState(binaryDetected)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [searchQuery, setSearchQuery] = useState("")
  const [pickerOpen, setPickerOpen] = useState(false)
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null)
  const [replaceCredentialId, setReplaceCredentialId] = useState<string | null>(null)
  const [apiKeyDraft, setApiKeyDraft] = useState("")
  const [formAnswers, setFormAnswers] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [removingCredId, setRemovingCredId] = useState<string | null>(null)

  const fetchCatalog = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const res = await fetch("/api/agents/opencode/providers", { cache: "no-store" })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setLoadError(data.error || "Failed to load OpenCode provider catalog.")
        setCliAvailable(false)
        return
      }
      setCliAvailable(Boolean(data.cliAvailable))
      setProviders(Array.isArray(data.providers) ? data.providers : [])
    } catch {
      setLoadError("Could not reach server to load OpenCode providers.")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!binaryDetected) {
      setCliAvailable(false)
      return
    }
    void fetchCatalog()
  }, [binaryDetected, fetchCatalog])

  const connectedProviders = useMemo(
    () => providers.filter((p) => p.credentials.length > 0),
    [providers]
  )

  const selectedProvider = useMemo(
    () => providers.find((p) => p.id === selectedProviderId) || null,
    [providers, selectedProviderId]
  )

  const quickPickProviders = useMemo(() => {
    const byId = new Map(providers.map((p) => [p.id, p]))
    return QUICK_PICK_IDS.map((id) => byId.get(id)).filter(
      (p): p is OpenCodeCatalogProvider => Boolean(p)
    )
  }, [providers])

  const filteredProviders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return providers.slice(0, 40)
    return providers
      .filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.id.toLowerCase().includes(q) ||
          p.envVars.some((e) => e.toLowerCase().includes(q))
      )
      .slice(0, 50)
  }, [providers, searchQuery])

  const openEditorForProvider = (providerId: string, credToReplace?: string | null) => {
    setSelectedProviderId(providerId)
    setReplaceCredentialId(credToReplace ?? null)
    setApiKeyDraft("")
    setFormAnswers({})
    setPickerOpen(false)
    setSearchQuery("")
  }

  const closeEditor = () => {
    setSelectedProviderId(null)
    setReplaceCredentialId(null)
    setApiKeyDraft("")
    setFormAnswers({})
  }

  const handleSave = async () => {
    if (!selectedProvider) return
    const key = apiKeyDraft.trim()
    if (!key) {
      toast.error("Enter an API key first")
      return
    }
    for (const field of selectedProvider.formFields) {
      if (field.required && !(formAnswers[field.key] || "").trim()) {
        toast.error(`${field.title} is required`)
        return
      }
    }

    setSaving(true)
    try {
      const res = await fetch("/api/agents/opencode/providers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerId: selectedProvider.id,
          apiKey: key,
          answer: Object.keys(formAnswers).length > 0 ? formAnswers : undefined,
          replaceCredentialId: replaceCredentialId || undefined,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data.error || `Failed to save ${selectedProvider.name} API key`)
        return
      }
      if (Array.isArray(data.providers)) {
        setProviders(data.providers)
      }
      toast.success(
        replaceCredentialId
          ? `Updated ${selectedProvider.name} API key in OpenCode`
          : `Added ${selectedProvider.name} API key to OpenCode`
      )
      closeEditor()
      onChanged()
    } catch {
      toast.error(`Failed to save ${selectedProvider.name} API key`)
    } finally {
      setSaving(false)
    }
  }

  const handleRemove = async (providerName: string, credentialId: string) => {
    setRemovingCredId(credentialId)
    try {
      const res = await fetch("/api/agents/opencode/providers", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ credentialId }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        toast.error(data.error || `Failed to remove ${providerName} API key`)
        return
      }
      if (Array.isArray(data.providers)) {
        setProviders(data.providers)
      }
      toast.success(`Removed ${providerName} API key from OpenCode`)
      onChanged()
    } catch {
      toast.error(`Failed to remove ${providerName} API key`)
    } finally {
      setRemovingCredId(null)
    }
  }

  if (!binaryDetected) {
    return null
  }

  return (
    <div className="space-y-3 rounded-lg border border-border/70 bg-muted/20 p-3">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
            <span className="text-xs font-semibold">OpenCode Provider API Keys</span>
            {connectedProviders.length > 0 && (
              <Badge
                variant="secondary"
                className="h-5 rounded-md bg-emerald-500/10 px-1.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
              >
                {connectedProviders.length} connected
              </Badge>
            )}
            {providers.length > 0 && (
              <span className="text-[11px] text-muted-foreground">
                {providers.length} built-in providers
              </span>
            )}
          </div>
          <p className="text-[11px] text-muted-foreground">
            Store API keys directly in OpenCode&apos;s built-in provider catalog (DeepSeek, xAI,
            Mistral, Moonshot, etc.).
          </p>
        </div>

        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={loading}
          onClick={() => void fetchCatalog()}
          className="h-7 gap-1 px-2 text-xs text-muted-foreground"
          title="Refresh OpenCode provider catalog"
        >
          <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      {loadError && (
        <p className="text-xs text-destructive">{loadError}</p>
      )}

      {/* Saved OpenCode Catalog API Keys */}
      {connectedProviders.length > 0 && (
        <div className="space-y-1.5">
          {connectedProviders.map((provider) =>
            provider.credentials.map((cred) => {
              const isRemoving = removingCredId === cred.id
              return (
                <div
                  key={cred.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-background/80 px-2.5 py-1.5"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                    <span className="truncate text-xs font-medium">{provider.name}</span>
                    <Badge
                      variant="outline"
                      className="h-4 rounded px-1.5 font-mono text-[10px] font-normal text-muted-foreground"
                    >
                      {provider.id}
                    </Badge>
                    {cred.label && cred.label.toLowerCase() !== "api key" && (
                      <span className="truncate text-[11px] text-muted-foreground">
                        ({cred.label})
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={isRemoving || saving}
                      onClick={() => openEditorForProvider(provider.id, cred.id)}
                      className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      Replace
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={isRemoving || saving}
                      onClick={() => void handleRemove(provider.name, cred.id)}
                      className="h-6 gap-1 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                      title={`Remove ${provider.name} API key`}
                    >
                      {isRemoving ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Trash2 className="h-3 w-3" />
                      )}
                      Remove
                    </Button>
                  </div>
                </div>
              )
            })
          )}
        </div>
      )}

      {/* Selected Provider API Key Form */}
      {selectedProvider ? (
        <form
          className="space-y-2.5 rounded-md border border-primary/40 bg-background p-3"
          onSubmit={(e) => {
            e.preventDefault()
            void handleSave()
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-semibold">
                {replaceCredentialId ? `Replace ${selectedProvider.name}` : `Add ${selectedProvider.name}`}{" "}
                API Key
              </span>
              <Badge
                variant="secondary"
                className="h-4 rounded px-1.5 font-mono text-[10px] font-normal"
              >
                {selectedProvider.id}
              </Badge>
              {selectedProvider.envVars[0] && (
                <span className="font-mono text-[10px] text-muted-foreground">
                  ({selectedProvider.envVars[0]})
                </span>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={closeEditor}
              className="h-6 w-6 p-0 text-muted-foreground"
              title="Close"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>

          <div className="space-y-1">
            <Label className="text-[11px] text-muted-foreground">
              {selectedProvider.keyLabel || "API key"}
            </Label>
            <Input
              type="password"
              value={apiKeyDraft}
              onChange={(e) => setApiKeyDraft(e.target.value)}
              placeholder={`Enter ${selectedProvider.name} ${selectedProvider.keyLabel.toLowerCase()}...`}
              autoComplete="off"
              autoFocus
              className="h-8 rounded-lg text-xs"
            />
          </div>

          {selectedProvider.formFields.map((field) => (
            <div key={field.key} className="space-y-1">
              <Label className="text-[11px] text-muted-foreground">
                {field.title}
                {field.required ? " *" : ""}
              </Label>
              <Input
                type="text"
                value={formAnswers[field.key] || ""}
                onChange={(e) =>
                  setFormAnswers((prev) => ({ ...prev, [field.key]: e.target.value }))
                }
                placeholder={field.placeholder || field.key}
                autoComplete="off"
                className="h-8 rounded-lg text-xs"
              />
            </div>
          ))}

          <div className="flex items-center gap-2 pt-0.5">
            <Button
              type="submit"
              size="sm"
              disabled={saving || !apiKeyDraft.trim()}
              className="h-7 gap-1.5 rounded-lg px-3 text-xs"
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Save className="h-3.5 w-3.5" />
              )}
              {saving ? "Saving & refreshing models..." : "Save API key"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={closeEditor}
              className="h-7 rounded-lg px-2.5 text-xs"
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : cliAvailable ? (
        <div className="space-y-2">
          {/* Search box across all built-in OpenCode providers */}
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchQuery}
              onFocus={() => setPickerOpen(true)}
              onChange={(e) => {
                setSearchQuery(e.target.value)
                setPickerOpen(true)
              }}
              placeholder={
                loading
                  ? "Loading OpenCode provider catalog..."
                  : `Add API key — search ${providers.length || ""} OpenCode providers (e.g. DeepSeek, xAI, Mistral)...`
              }
              disabled={loading && providers.length === 0}
              className="h-8 rounded-lg bg-background pl-8 pr-7 text-xs"
            />
            {(searchQuery || pickerOpen) && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery("")
                  setPickerOpen(false)
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                title="Close provider list"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* Filtered dropdown list when searching or focused */}
          {pickerOpen && providers.length > 0 && (
            <div className="max-h-52 overflow-y-auto rounded-md border border-border bg-background p-1 shadow-sm">
              {filteredProviders.length === 0 ? (
                <p className="px-2 py-3 text-center text-xs text-muted-foreground">
                  No matching API-key providers found for &ldquo;{searchQuery}&rdquo;.
                </p>
              ) : (
                filteredProviders.map((p) => {
                  const hasKey = p.credentials.length > 0
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => openEditorForProvider(p.id, p.credentials[0]?.id ?? null)}
                      className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-muted/70"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        {hasKey ? (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                        ) : (
                          <Plus className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <span className="truncate font-medium">{p.name}</span>
                        <span className="truncate font-mono text-[10px] text-muted-foreground">
                          {p.id}
                        </span>
                      </div>
                      <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                        {hasKey ? "Replace key" : p.envVars[0] || "API key"}
                      </span>
                    </button>
                  )
                })
              )}
            </div>
          )}

          {/* Quick-pick chips for popular OpenCode providers when dropdown is closed */}
          {!pickerOpen && quickPickProviders.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-muted-foreground">Quick add:</span>
              {quickPickProviders.map((p) => {
                const hasKey = p.credentials.length > 0
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => openEditorForProvider(p.id, p.credentials[0]?.id ?? null)}
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                      hasKey
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/15 dark:text-emerald-400"
                        : "border-border/70 bg-background text-muted-foreground hover:border-border hover:text-foreground"
                    }`}
                  >
                    {hasKey ? (
                      <CheckCircle2 className="h-2.5 w-2.5" />
                    ) : (
                      <Plus className="h-2.5 w-2.5" />
                    )}
                    {p.name}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
