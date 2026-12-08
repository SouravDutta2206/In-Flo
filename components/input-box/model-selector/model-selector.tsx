"use client"

import React, { useState, useEffect, useMemo, useCallback, useRef } from "react"
import { Brain, RefreshCw, Search, X } from "lucide-react"
import { toast } from "sonner"
import { useChat } from "@/context/chat-context"
import {
  formatAcpModelDisplayName,
  getAcpSubheading,
  getApiSubheading,
  getFamilyIdForProvider,
  getHybridFamilyById,
  getHybridFamilyForAgent,
} from "@/lib/provider-families"
import { useSettingsModalStore } from "@/lib/settings-modal-store"
import { cn } from "@/lib/utils"
import type { AcpConfigOption, ExternalAgentConfig } from "@/types/agent"
import type { GroupedModels, Model, ThinkingLevel } from "@/types/models"
import { useModelFetcher } from "@/components/input-box/model-selector/hooks/use-model-fetcher"
import { usePinnedModels } from "@/components/input-box/model-selector/hooks/use-pinned-models"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { ComposerControl } from "@/components/input-box/composer-control"
import { EffortGlyph, resolveThinkingEffortGlyph } from "./effort-glyph"
import {
  ModelPickerSidebar,
  ProviderLogo,
  getProviderDisplayName,
  type ModelPickerTabId,
  type ProviderSidebarTab,
} from "./model-picker-sidebar"
import { ModelListRow } from "./model-list-row"

const THINKING_LEVEL_LABELS: Record<ThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
}

const VALID_THINKING_LEVELS = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
])

const TAB_PREFERRED_ORDER = [
  "gemini",
  "anthropic",
  "openai",
  "ollama",
  "openrouter",
  "groq",
  "nvidia",
  "huggingface",
]

interface TabBucket {
  tabId: string
  acpAgent: ExternalAgentConfig | null
  acpModels: Model[]
  apiProvider: string | null
  apiModels: Model[]
  isStandaloneAcp: boolean
}

interface RenderSection {
  id: string
  title: string | null
  models: Model[]
  acpAgent?: ExternalAgentConfig | null
}

function toThinkingLevel(raw: string): ThinkingLevel | null {
  const norm = raw.trim().toLowerCase().replace(/[\s_-]+/g, "")
  if (norm === "none" || norm === "disabled" || norm === "off") return "off"
  if (norm === "minimal" || norm === "min") return "minimal"
  if (norm === "low") return "low"
  if (norm === "medium" || norm === "med" || norm === "normal") return "medium"
  if (norm === "high") return "high"
  if (norm === "xhigh" || norm === "extra" || norm === "extrahigh") return "xhigh"
  if (norm === "max" || norm === "maximum") return "max"
  if (VALID_THINKING_LEVELS.has(norm as ThinkingLevel)) return norm as ThinkingLevel
  return null
}

function findAcpModelOption(options: AcpConfigOption[] | undefined): AcpConfigOption | null {
  if (!options?.length) return null
  return options.find((o) => o.category === "model" || o.id === "model") ?? null
}

function findAcpThoughtOption(options: AcpConfigOption[] | undefined): AcpConfigOption | null {
  if (!options?.length) return null
  return (
    options.find(
      (o) =>
        o.category === "thought_level" ||
        o.category === "reasoning" ||
        /thought|effort|reason/i.test(o.id)
    ) ?? null
  )
}

function modelItemKey(model: Pick<Model, "provider" | "model_id">): string {
  return `${model.provider}:${model.model_id}`
}

function scoreModelSearch(
  model: Model,
  query: string,
  isFavorite: boolean,
  customLabels: Readonly<Record<string, string>>
): number {
  const q = query.trim().toLowerCase()
  if (!q) return 0
  const name = model.name.toLowerCase()
  const id = model.model_id.toLowerCase()
  const provider = getProviderDisplayName(model.provider, customLabels).toLowerCase()
  const rawProvider = model.provider.toLowerCase()
  const familyId = getFamilyIdForProvider(model.provider)
  const familyName = getProviderDisplayName(familyId, customLabels).toLowerCase()
  const acpTag = model.provider.startsWith("acp:") ? "acp" : "api"

  let score = -1
  if (name === q || id === q) score = 1000
  else if (name.startsWith(q)) score = 850
  else if (id.startsWith(q)) score = 800
  else if (name.includes(q)) score = 650 - name.indexOf(q)
  else if (id.includes(q)) score = 550 - id.indexOf(q)
  else if (
    provider.includes(q) ||
    rawProvider.includes(q) ||
    familyName.includes(q) ||
    acpTag === q
  ) {
    score = 400
  } else {
    const haystack = `${name} ${id} ${provider} ${familyName} ${acpTag}`
    let qi = 0
    for (let i = 0; i < haystack.length && qi < q.length; i++) {
      if (haystack[i] === q[qi]) qi++
    }
    if (qi === q.length) score = 200
  }

  if (score < 0) return -1
  return score + (isFavorite ? 120 : 0)
}

export function ModelSelector({ align = "end" }: { align?: "start" | "end" } = {}) {
  const {
    activeSpace,
    currentThread,
    settings,
    updatePreferences,
    externalAgents,
    refreshExternalAgents,
    selectedAgentId,
    setSelectedAgentId,
    activeAgentConfigOptions,
    agentConfigOverrides,
    setAgentConfigOverride,
  } = useChat()

  const [open, setOpen] = useState(false)
  const [selectedTab, setSelectedTab] = useState<ModelPickerTabId>("")
  const [searchTerm, setSearchTerm] = useState("")
  const [freeOnly, setFreeOnly] = useState(false)
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null)
  const [scrollFade, setScrollFade] = useState({ top: false, bottom: false })
  const [probingExternalId, setProbingExternalId] = useState<string | null>(null)

  const searchInputRef = useRef<HTMLInputElement>(null)
  const listViewportRef = useRef<HTMLDivElement>(null)
  const pickerContentRef = useRef<HTMLDivElement>(null)

  const {
    groupedModels: builtinGroupedModels,
    isLoading,
    getProviders: getBuiltinProviders,
    getActiveModelProvider,
    fetchIfStale,
    refetch,
  } = useModelFetcher(settings)
  const { mounted, isPinned, togglePin } = usePinnedModels()

  const canUseExternalAgents = activeSpace === "code" && !currentThread?.ephemeral

  const enabledExternalAgents = useMemo<ExternalAgentConfig[]>(
    () => (canUseExternalAgents ? externalAgents.filter((a) => a.enabled) : []),
    [canUseExternalAgents, externalAgents]
  )

  const activeExternalAgent = useMemo<ExternalAgentConfig | null>(
    () =>
      canUseExternalAgents && selectedAgentId !== "builtin"
        ? enabledExternalAgents.find((a) => a.id === selectedAgentId) ?? null
        : null,
    [canUseExternalAgents, enabledExternalAgents, selectedAgentId]
  )

  const isExternalSelected = Boolean(activeExternalAgent)

  const externalAgentLabels = useMemo<Record<string, string>>(() => {
    const map: Record<string, string> = {}
    for (const a of externalAgents) {
      map[a.id] = a.name
    }
    return map
  }, [externalAgents])

  const getAgentConfigOptions = useCallback(
    (agent: ExternalAgentConfig): AcpConfigOption[] => {
      if (agent.id === selectedAgentId && activeAgentConfigOptions.length > 0) {
        return activeAgentConfigOptions
      }
      return agent.advertisedConfigOptions || []
    },
    [activeAgentConfigOptions, selectedAgentId]
  )

  // Combine built-in API models and enabled external ACP agents into unified provider-family tabs
  const { groupedModels, builtinProviders, sidebarTabs, tabBuckets, tabIds } = useMemo(() => {
    const bProviders = getBuiltinProviders()
    const combined: GroupedModels = { ...builtinGroupedModels }
    const buckets = new Map<string, TabBucket>()

    const ensureBucket = (tabId: string, isStandaloneAcp: boolean): TabBucket => {
      const existing = buckets.get(tabId)
      if (existing) return existing
      const created: TabBucket = {
        tabId,
        acpAgent: null,
        acpModels: [],
        apiProvider: isStandaloneAcp ? null : tabId,
        apiModels: [],
        isStandaloneAcp,
      }
      buckets.set(tabId, created)
      return created
    }

    // 1. Add built-in API models
    for (const provider of bProviders) {
      const models = builtinGroupedModels[provider] ?? []
      if (models.length === 0) continue
      const tabId = getFamilyIdForProvider(provider)
      const bucket = ensureBucket(tabId, false)
      bucket.apiProvider = provider
      bucket.apiModels = models
    }

    // 2. Merge enabled external ACP agents into their linked family tab (or own standalone tab)
    for (const agent of enabledExternalAgents) {
      const opts = getAgentConfigOptions(agent)
      const modelOpt = findAcpModelOption(opts)
      const thoughtOpt = findAcpThoughtOption(opts)
      const thoughtLevels = thoughtOpt
        ? thoughtOpt.options
            .map((o) => toThinkingLevel(o.value))
            .filter((lvl): lvl is ThinkingLevel => lvl !== null)
        : []

      let modelsForAgent: Model[]
      if (modelOpt && modelOpt.options.length > 0) {
        modelsForAgent = modelOpt.options.map((opt) => ({
          provider: agent.id,
          model_id: opt.value,
          name: formatAcpModelDisplayName(opt.name, opt.value, agent.id, agent.authDriver),
          reasoning: thoughtLevels.length > 0,
          thinkingLevels: thoughtLevels.length > 0 ? thoughtLevels : undefined,
          capabilities: { input: [], output: [] },
        }))
      } else {
        const fallbackId = agent.defaultModel || "default"
        modelsForAgent = [
          {
            provider: agent.id,
            model_id: fallbackId,
            name: agent.defaultModel || `${agent.name} (Default)`,
            reasoning: thoughtLevels.length > 0,
            thinkingLevels: thoughtLevels.length > 0 ? thoughtLevels : undefined,
            capabilities: { input: [], output: [] },
          },
        ]
      }

      combined[agent.id] = modelsForAgent

      const hybridFamily = getHybridFamilyForAgent(agent.id, agent.authDriver)
      const tabId = hybridFamily ? hybridFamily.familyId : agent.id
      const bucket = ensureBucket(tabId, !hybridFamily)
      bucket.acpAgent = agent
      bucket.acpModels = modelsForAgent
    }

    const sortedBuckets = Array.from(buckets.values()).sort((a, b) => {
      if (a.isStandaloneAcp !== b.isStandaloneAcp) return a.isStandaloneAcp ? 1 : -1
      const ia = TAB_PREFERRED_ORDER.indexOf(a.tabId)
      const ib = TAB_PREFERRED_ORDER.indexOf(b.tabId)
      if (ia !== -1 || ib !== -1) {
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib)
      }
      return a.tabId.localeCompare(b.tabId)
    })

    const tabs: ProviderSidebarTab[] = sortedBuckets.map((bucket) => {
      const hybrid = getHybridFamilyById(bucket.tabId)
      const label = hybrid
        ? hybrid.displayName
        : bucket.acpAgent && bucket.isStandaloneAcp
          ? bucket.acpAgent.name
          : getProviderDisplayName(bucket.tabId, externalAgentLabels)
      const acpCount = bucket.acpModels.length
      const apiCount = bucket.apiModels.length
      const acpUnauthenticated = bucket.acpAgent?.authStatus?.status === "unauthenticated"
      // On hybrid tabs (API + ACP), only show the tab-level amber dot if no working API models exist;
      // the ACP section header inside the tab still displays its own inline "Sign in" action.
      const unauthenticated = Boolean(acpUnauthenticated && apiCount === 0)

      let tooltip: string
      if (bucket.acpAgent && apiCount > 0) {
        tooltip = `${label} · ${bucket.acpAgent.name} ACP (${acpCount}) + API (${apiCount})`
      } else if (bucket.acpAgent) {
        tooltip = `${bucket.acpAgent.name} · ACP (${acpCount})`
      } else {
        tooltip = `${label} (${apiCount})`
      }
      if (acpUnauthenticated) {
        tooltip += ` · ${bucket.acpAgent!.name} sign-in required`
      }

      return {
        id: bucket.tabId,
        label,
        logoProvider: bucket.tabId,
        tooltip,
        unauthenticated,
        isStandaloneAcp: bucket.isStandaloneAcp,
      }
    })

    const bucketRecord: Record<string, TabBucket> = {}
    for (const b of sortedBuckets) {
      bucketRecord[b.tabId] = b
    }

    return {
      groupedModels: combined,
      builtinProviders: bProviders,
      sidebarTabs: tabs,
      tabBuckets: bucketRecord,
      tabIds: sortedBuckets.map((b) => b.tabId),
    }
  }, [
    builtinGroupedModels,
    enabledExternalAgents,
    externalAgentLabels,
    getAgentConfigOptions,
    getBuiltinProviders,
  ])

  const allModels = useMemo<Model[]>(() => {
    const out: Model[] = []
    for (const id of tabIds) {
      const b = tabBuckets[id]
      if (!b) continue
      if (b.acpModels.length > 0) out.push(...b.acpModels)
      if (b.apiModels.length > 0) out.push(...b.apiModels)
    }
    return out
  }, [tabBuckets, tabIds])

  const allFavorites = useMemo(
    () =>
      allModels
        .filter((m) => isPinned(m.provider, m.model_id))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [allModels, isPinned]
  )

  const activeExternalOpts = useMemo(
    () => (activeExternalAgent ? getAgentConfigOptions(activeExternalAgent) : []),
    [activeExternalAgent, getAgentConfigOptions]
  )
  const activeExternalModelOpt = useMemo(
    () => findAcpModelOption(activeExternalOpts),
    [activeExternalOpts]
  )
  const activeExternalThoughtOpt = useMemo(
    () => findAcpThoughtOption(activeExternalOpts),
    [activeExternalOpts]
  )

  const selectedProviderKey = isExternalSelected
    ? selectedAgentId
    : settings.activeProvider || ""

  const selectedModelId = useMemo(() => {
    if (isExternalSelected && activeExternalAgent) {
      const savedDefault = activeExternalAgent.defaultModel
      const savedDefaultValid = Boolean(
        savedDefault &&
          (!activeExternalModelOpt ||
            activeExternalModelOpt.options.length === 0 ||
            activeExternalModelOpt.options.some((o) => o.value === savedDefault))
      )
      return (
        (activeExternalModelOpt ? agentConfigOverrides[activeExternalModelOpt.id] : undefined) ||
        agentConfigOverrides.model ||
        (savedDefaultValid ? savedDefault : null) ||
        activeExternalModelOpt?.currentValue ||
        savedDefault ||
        "default"
      )
    }
    return settings.activeModel || ""
  }, [
    activeExternalAgent,
    activeExternalModelOpt,
    agentConfigOverrides,
    isExternalSelected,
    settings.activeModel,
  ])

  const selectedModelObj = useMemo<Model | null>(() => {
    if (!selectedModelId) return null
    if (selectedProviderKey && groupedModels[selectedProviderKey]) {
      const exact = groupedModels[selectedProviderKey].find(
        (m) => m.model_id === selectedModelId
      )
      if (exact) return exact
    }
    if (!isExternalSelected) {
      for (const provider of builtinProviders) {
        const m = groupedModels[provider]?.find((item) => item.model_id === selectedModelId)
        if (m) return m
      }
    }
    return null
  }, [
    builtinProviders,
    groupedModels,
    isExternalSelected,
    selectedModelId,
    selectedProviderKey,
  ])

  const resolvedProviderLogo = useMemo(() => {
    if (isExternalSelected) return selectedAgentId
    if (settings.activeProvider && groupedModels[settings.activeProvider]) {
      return settings.activeProvider
    }
    const current = getActiveModelProvider(settings.activeModel)
    if (current && groupedModels[current]) return current
    return tabIds[0] || ""
  }, [
    getActiveModelProvider,
    groupedModels,
    isExternalSelected,
    selectedAgentId,
    settings.activeModel,
    settings.activeProvider,
    tabIds,
  ])

  const resolvedTabId = useMemo(() => {
    if (isExternalSelected && activeExternalAgent) {
      const fam = getFamilyIdForProvider(activeExternalAgent.id, activeExternalAgent.authDriver)
      if (tabBuckets[fam]) return fam
    }
    if (settings.activeProvider) {
      const fam = getFamilyIdForProvider(settings.activeProvider)
      if (tabBuckets[fam]) return fam
    }
    const current = getActiveModelProvider(settings.activeModel)
    if (current) {
      const fam = getFamilyIdForProvider(current)
      if (tabBuckets[fam]) return fam
    }
    return tabIds[0] || ""
  }, [
    activeExternalAgent,
    getActiveModelProvider,
    isExternalSelected,
    settings.activeModel,
    settings.activeProvider,
    tabBuckets,
    tabIds,
  ])

  const matchedExternalModelOpt = isExternalSelected
    ? activeExternalModelOpt?.options.find((o) => o.value === selectedModelId)
    : undefined

  const displayName =
    selectedModelObj?.name ||
    (isExternalSelected
      ? (matchedExternalModelOpt
          ? formatAcpModelDisplayName(
              matchedExternalModelOpt.name,
              matchedExternalModelOpt.value,
              activeExternalAgent?.id,
              activeExternalAgent?.authDriver
            )
          : null) ||
        (selectedModelId !== "default" ? selectedModelId : activeExternalAgent?.name)
      : selectedModelId) ||
    "Choose model"

  // Unified Thinking Effort controls (works identically for built-in models and ACP agents)
  const effortState = useMemo(() => {
    if (isExternalSelected) {
      if (!activeExternalThoughtOpt || activeExternalThoughtOpt.options.length === 0) {
        return {
          supported: false,
          options: [] as Array<{ value: string; label: string }>,
          activeValue: "",
          activeLabel: "",
          glyph: null as ReturnType<typeof resolveThinkingEffortGlyph> | null,
        }
      }
      const options = activeExternalThoughtOpt.options.map((o) => ({
        value: o.value,
        label: o.name || o.value,
      }))
      const currentVal =
        agentConfigOverrides[activeExternalThoughtOpt.id] ||
        activeExternalThoughtOpt.currentValue ||
        options[0].value
      const activeOpt = options.find((o) => o.value === currentVal) ?? options[0]
      const normalizedLevels = options
        .map((o) => toThinkingLevel(o.value))
        .filter((lvl): lvl is ThinkingLevel => lvl !== null)
      const activeNorm = toThinkingLevel(activeOpt.value)
      const glyph =
        normalizedLevels.length > 0 && activeNorm
          ? resolveThinkingEffortGlyph(normalizedLevels, activeNorm)
          : null
      return {
        supported: true,
        options,
        activeValue: activeOpt.value,
        activeLabel: activeOpt.label,
        glyph,
      }
    }

    const levels: ThinkingLevel[] = !selectedModelObj?.reasoning
      ? ["off"]
      : selectedModelObj.thinkingLevels && selectedModelObj.thinkingLevels.length > 0
        ? selectedModelObj.thinkingLevels
        : ["off", "low", "medium", "high"]

    const supported = Boolean(selectedModelObj?.reasoning && levels.some((l) => l !== "off"))
    if (!supported) {
      return {
        supported: false,
        options: [] as Array<{ value: string; label: string }>,
        activeValue: "off",
        activeLabel: "Off",
        glyph: null as ReturnType<typeof resolveThinkingEffortGlyph> | null,
      }
    }

    const current = settings.thinkingLevel || "medium"
    const active: ThinkingLevel = levels.includes(current)
      ? current
      : levels.includes("medium")
        ? "medium"
        : levels[levels.length - 1] || "low"

    return {
      supported: true,
      options: levels.map((lvl) => ({ value: lvl, label: THINKING_LEVEL_LABELS[lvl] })),
      activeValue: active,
      activeLabel: THINKING_LEVEL_LABELS[active],
      glyph: resolveThinkingEffortGlyph(levels, active),
    }
  }, [
    activeExternalThoughtOpt,
    agentConfigOverrides,
    isExternalSelected,
    selectedModelObj,
    settings.thinkingLevel,
  ])

  const isSearching = searchTerm.trim().length > 0
  const showSidebar = !isSearching && (tabIds.length > 0 || canUseExternalAgents)

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen)
      if (nextOpen) {
        void fetchIfStale()
        setSearchTerm("")
        const activeIsFav = Boolean(
          selectedModelObj && isPinned(selectedModelObj.provider, selectedModelObj.model_id)
        )
        setSelectedTab(
          isExternalSelected
            ? activeIsFav
              ? "favorites"
              : resolvedTabId
            : allFavorites.length > 0
              ? "favorites"
              : resolvedTabId
        )
        setHighlightedKey(selectedModelObj ? modelItemKey(selectedModelObj) : null)
        requestAnimationFrame(() => {
          searchInputRef.current?.focus({ preventScroll: true })
        })
      }
    },
    [
      allFavorites.length,
      fetchIfStale,
      isExternalSelected,
      isPinned,
      resolvedTabId,
      selectedModelObj,
    ]
  )

  // Global shortcut: Ctrl+Shift+M / Cmd+Shift+M toggles model picker
  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "m") {
        e.preventDefault()
        handleOpenChange(!open)
      }
    }
    window.addEventListener("keydown", onGlobalKeyDown)
    return () => window.removeEventListener("keydown", onGlobalKeyDown)
  }, [handleOpenChange, open])

  // Ensure selectedTab stays valid if providers load/change while open
  useEffect(() => {
    if (
      (!selectedTab || (selectedTab !== "favorites" && !tabBuckets[selectedTab])) &&
      resolvedTabId
    ) {
      setSelectedTab(allFavorites.length > 0 && !isExternalSelected ? "favorites" : resolvedTabId)
    }
  }, [allFavorites.length, isExternalSelected, resolvedTabId, selectedTab, tabBuckets])

  const hasFreeModelsInScope = useMemo(() => {
    const scope = isSearching
      ? allModels
      : selectedTab === "favorites"
        ? allFavorites
        : (() => {
            const b = tabBuckets[selectedTab]
            return b ? [...b.acpModels, ...b.apiModels] : []
          })()
    return scope.some((m) => m.isFree)
  }, [allFavorites, allModels, isSearching, selectedTab, tabBuckets])

  const { sections, visibleModels } = useMemo(() => {
    const applyFree = (list: Model[]) =>
      freeOnly && hasFreeModelsInScope ? list.filter((m) => m.isFree) : list

    const sortPinnedFirst = (list: Model[]) => {
      const pinned = list
        .filter((m) => isPinned(m.provider, m.model_id))
        .sort((a, b) => a.name.localeCompare(b.name))
      const rest = list.filter((m) => !isPinned(m.provider, m.model_id))
      return [...pinned, ...rest]
    }

    if (isSearching) {
      const scored = applyFree(allModels)
        .map((model) => ({
          model,
          score: scoreModelSearch(
            model,
            searchTerm,
            isPinned(model.provider, model.model_id),
            externalAgentLabels
          ),
        }))
        .filter((item) => item.score >= 0)
        .sort((a, b) => b.score - a.score || a.model.name.localeCompare(b.model.name))
        .map((item) => item.model)
      return {
        sections: scored.length > 0 ? [{ id: "search", title: null, models: scored }] : [],
        visibleModels: scored,
      }
    }

    if (selectedTab === "favorites") {
      const favs = applyFree(allFavorites)
      return {
        sections: favs.length > 0 ? [{ id: "favorites", title: null, models: favs }] : [],
        visibleModels: favs,
      }
    }

    const bucket = tabBuckets[selectedTab]
    if (!bucket) {
      return { sections: [] as RenderSection[], visibleModels: [] as Model[] }
    }

    const builtSections: RenderSection[] = []

    // Always place ACP section on top when an enabled ACP agent belongs to this tab
    if (bucket.acpAgent && bucket.acpModels.length > 0) {
      const acpFiltered = sortPinnedFirst(applyFree(bucket.acpModels))
      if (acpFiltered.length > 0) {
        builtSections.push({
          id: `acp:${bucket.acpAgent.id}`,
          title: getAcpSubheading(
            bucket.acpAgent.id,
            bucket.acpAgent.name,
            bucket.acpAgent.authDriver
          ),
          models: acpFiltered,
          acpAgent: bucket.acpAgent,
        })
      }
    }

    // API models section underneath (or split into Favorites + All when API-only)
    if (bucket.apiProvider && bucket.apiModels.length > 0) {
      const apiFiltered = applyFree(bucket.apiModels)
      if (apiFiltered.length > 0) {
        if (bucket.acpAgent) {
          builtSections.push({
            id: `api:${bucket.apiProvider}`,
            title: getApiSubheading(
              bucket.apiProvider,
              getProviderDisplayName(bucket.apiProvider, externalAgentLabels)
            ),
            models: sortPinnedFirst(apiFiltered),
          })
        } else {
          const pinned = apiFiltered
            .filter((m) => isPinned(m.provider, m.model_id))
            .sort((a, b) => a.name.localeCompare(b.name))
          const regular = apiFiltered.filter((m) => !isPinned(m.provider, m.model_id))
          if (pinned.length > 0) {
            builtSections.push({ id: "pinned", title: "Favorites", models: pinned })
          }
          if (regular.length > 0) {
            builtSections.push({
              id: `api:${bucket.apiProvider}`,
              title: pinned.length > 0 ? getApiSubheading(bucket.apiProvider) : null,
              models: regular,
            })
          }
        }
      }
    }

    return {
      sections: builtSections,
      visibleModels: builtSections.flatMap((s) => s.models),
    }
  }, [
    allFavorites,
    allModels,
    externalAgentLabels,
    freeOnly,
    hasFreeModelsInScope,
    isPinned,
    isSearching,
    searchTerm,
    selectedTab,
    tabBuckets,
  ])

  const activeHighlightedKey = useMemo(() => {
    if (visibleModels.length === 0) return null
    if (highlightedKey && visibleModels.some((m) => modelItemKey(m) === highlightedKey)) {
      return highlightedKey
    }
    if (
      selectedModelObj &&
      visibleModels.some((m) => modelItemKey(m) === modelItemKey(selectedModelObj))
    ) {
      return modelItemKey(selectedModelObj)
    }
    return modelItemKey(visibleModels[0])
  }, [highlightedKey, selectedModelObj, visibleModels])

  const updateScrollFade = useCallback(() => {
    const el = listViewportRef.current
    if (!el) return
    const top = el.scrollTop > 4
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 4
    setScrollFade((prev) =>
      prev.top === top && prev.bottom === bottom ? prev : { top, bottom }
    )
  }, [])

  useEffect(() => {
    if (!open) return
    const raf = requestAnimationFrame(updateScrollFade)
    return () => cancelAnimationFrame(raf)
  }, [open, visibleModels.length, selectedTab, searchTerm, updateScrollFade])

  const scrollRowIntoView = useCallback((key: string) => {
    const viewport = listViewportRef.current
    if (!viewport) return
    const el = viewport.querySelector<HTMLElement>(
      `[data-model-row-key="${CSS.escape(key)}"]`
    )
    el?.scrollIntoView({ block: "nearest" })
  }, [])

  const isRowSelected = useCallback(
    (model: Model): boolean => {
      if (model.provider.startsWith("acp:")) {
        return (
          isExternalSelected &&
          selectedAgentId === model.provider &&
          selectedModelId === model.model_id
        )
      }
      return (
        !isExternalSelected &&
        selectedModelId === model.model_id &&
        (!settings.activeProvider || settings.activeProvider === model.provider)
      )
    },
    [isExternalSelected, selectedAgentId, selectedModelId, settings.activeProvider]
  )

  const handleSelectModel = useCallback(
    (model: Model) => {
      if (model.provider.startsWith("acp:")) {
        const targetAgent = enabledExternalAgents.find((a) => a.id === model.provider)
        const targetOpts = targetAgent ? getAgentConfigOptions(targetAgent) : []
        const targetModelOpt = findAcpModelOption(targetOpts)
        const targetThoughtOpt = findAcpThoughtOption(targetOpts)
        const modelConfigKey = targetModelOpt?.id || "model"
        const wasAlreadySelected =
          isExternalSelected &&
          selectedAgentId === model.provider &&
          selectedModelId === model.model_id

        setSelectedAgentId(
          model.provider,
          model.model_id !== "default" ? { [modelConfigKey]: model.model_id } : undefined
        )

        if (model.model_id !== "default") {
          void fetch(`/api/agents/${encodeURIComponent(model.provider)}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ defaultModel: model.model_id }),
          })
            .then((res) => {
              if (res.ok) void refreshExternalAgents(false)
            })
            .catch(() => {})
        }

        const hasEffort = Boolean(targetThoughtOpt && targetThoughtOpt.options.length > 0)
        if (!hasEffort || wasAlreadySelected) {
          setOpen(false)
        }
        return
      }

      // Built-in API / Ollama model
      if (selectedAgentId !== "builtin") {
        setSelectedAgentId("builtin")
      }

      const levels =
        model.reasoning && model.thinkingLevels && model.thinkingLevels.length > 0
          ? model.thinkingLevels
          : (["off"] as ThinkingLevel[])
      const modelHasReasoning = Boolean(model.reasoning && levels.some((l) => l !== "off"))
      const wasAlreadySelected =
        !isExternalSelected &&
        model.model_id === settings.activeModel &&
        model.provider === settings.activeProvider

      let nextThinking = settings.thinkingLevel || "medium"
      if (!model.reasoning) {
        nextThinking = "off"
      } else if (!levels.includes(nextThinking)) {
        nextThinking = levels.includes("medium")
          ? "medium"
          : levels.includes("high")
            ? "high"
            : levels[0]
      }

      void updatePreferences({
        activeModel: model.model_id,
        activeProvider: model.provider,
        thinkingLevel: nextThinking,
      })

      if (!modelHasReasoning || wasAlreadySelected) {
        setOpen(false)
      }
    },
    [
      enabledExternalAgents,
      getAgentConfigOptions,
      isExternalSelected,
      refreshExternalAgents,
      selectedAgentId,
      selectedModelId,
      setSelectedAgentId,
      settings.activeModel,
      settings.activeProvider,
      settings.thinkingLevel,
      updatePreferences,
    ]
  )

  const handleSelectEffortValue = useCallback(
    (value: string) => {
      if (isExternalSelected && activeExternalThoughtOpt) {
        setAgentConfigOverride(activeExternalThoughtOpt.id, value)
        return
      }
      void updatePreferences({ thinkingLevel: value as ThinkingLevel })
    },
    [activeExternalThoughtOpt, isExternalSelected, setAgentConfigOverride, updatePreferences]
  )

  const handleRefresh = useCallback(async () => {
    const bucket = selectedTab !== "favorites" ? tabBuckets[selectedTab] : null
    const targetAgent = bucket?.acpAgent ?? null
    const tasks: Promise<unknown>[] = []

    if (!bucket || bucket.apiProvider) {
      tasks.push(refetch(true))
    }

    if (targetAgent) {
      setProbingExternalId(targetAgent.id)
      tasks.push(
        (async () => {
          try {
            const res = await fetch(`/api/agents/${encodeURIComponent(targetAgent.id)}/probe`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ mode: "active" }),
            })
            const data = await res.json().catch(() => ({}))
            await refreshExternalAgents(false)
            if (!res.ok || data.ok === false) {
              toast.error(data.error || `Failed to refresh models for ${targetAgent.name}`)
            } else {
              toast.success(`Refreshed models for ${targetAgent.name}`)
            }
          } finally {
            setProbingExternalId(null)
          }
        })()
      )
    }

    await Promise.all(tasks)
  }, [refetch, refreshExternalAgents, selectedTab, tabBuckets])

  const handleToggleFavorite = useCallback(
    (provider: string, modelId: string, e?: React.MouseEvent) => {
      togglePin(provider, modelId, e)
    },
    [togglePin]
  )

  const handleSelectSidebarTab = useCallback((tab: ModelPickerTabId) => {
    setSelectedTab(tab)
    setHighlightedKey(null)
    if (typeof window !== "undefined" && !window.matchMedia("(pointer: coarse)").matches) {
      requestAnimationFrame(() => searchInputRef.current?.focus({ preventScroll: true }))
    }
  }, [])

  const cycleProviderTab = useCallback(
    (direction: 1 | -1) => {
      const tabs: ModelPickerTabId[] = ["favorites", ...tabIds]
      if (tabs.length === 0) return
      const idx = tabs.indexOf(selectedTab)
      const next = tabs[(idx + direction + tabs.length) % tabs.length]
      setSearchTerm("")
      handleSelectSidebarTab(next)
    },
    [handleSelectSidebarTab, selectedTab, tabIds]
  )

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return

    if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      return
    }

    if ((e.ctrlKey || e.metaKey) && (e.key === "[" || e.key === "]")) {
      e.preventDefault()
      cycleProviderTab(e.key === "]" ? 1 : -1)
      return
    }

    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const digit = Number.parseInt(e.key, 10)
      if (!Number.isNaN(digit) && digit >= 1 && digit <= 9) {
        const target = visibleModels[digit - 1]
        if (target) {
          e.preventDefault()
          handleSelectModel(target)
        }
        return
      }
    }

    if (
      showSidebar &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      ((e.key === "ArrowLeft" && !e.shiftKey && searchTerm.length === 0) ||
        (e.key === "Tab" && e.shiftKey))
    ) {
      const sidebar = pickerContentRef.current?.querySelector("[data-model-picker-sidebar]")
      const button =
        sidebar?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]:not(:disabled)') ??
        sidebar?.querySelector<HTMLButtonElement>("button:not(:disabled)")
      if (button) {
        e.preventDefault()
        button.focus()
        return
      }
    }

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (visibleModels.length === 0) return
      e.preventDefault()
      const idx = visibleModels.findIndex((m) => modelItemKey(m) === activeHighlightedKey)
      const delta = e.key === "ArrowDown" ? 1 : -1
      const nextIdx =
        idx < 0
          ? delta === 1
            ? 0
            : visibleModels.length - 1
          : (idx + delta + visibleModels.length) % visibleModels.length
      const nextKey = modelItemKey(visibleModels[nextIdx])
      setHighlightedKey(nextKey)
      scrollRowIntoView(nextKey)
      return
    }

    if (e.key === "Enter" && activeHighlightedKey) {
      const match = visibleModels.find((m) => modelItemKey(m) === activeHighlightedKey)
      if (match) {
        e.preventDefault()
        handleSelectModel(match)
      }
    }
  }

  if (!mounted) return null

  const isRefreshingNow = isLoading || probingExternalId !== null
  const needsAuth = Boolean(
    isExternalSelected && activeExternalAgent?.authStatus?.status === "unauthenticated"
  )

  const activeBucket = selectedTab !== "favorites" ? tabBuckets[selectedTab] ?? null : null
  const currentScopeTitle = isSearching
    ? "Search Results"
    : selectedTab === "favorites"
      ? "Favorites"
      : activeBucket
        ? getHybridFamilyById(activeBucket.tabId)?.displayName ||
          (activeBucket.acpAgent && activeBucket.isStandaloneAcp
            ? activeBucket.acpAgent.name
            : getProviderDisplayName(activeBucket.tabId, externalAgentLabels))
        : "Models"

  const triggerTooltip = [
    displayName,
    isExternalSelected && activeExternalAgent ? `${activeExternalAgent.name} (ACP)` : null,
    effortState.supported ? `Thinking: ${effortState.activeLabel}` : null,
    needsAuth ? "Sign-in required" : null,
    "Ctrl+Shift+M",
  ]
    .filter(Boolean)
    .join(" · ")

  return (
    <Popover open={open} onOpenChange={handleOpenChange} modal={false}>
      <TooltipProvider delayDuration={350}>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <ComposerControl
                data-chat-provider-model-picker="true"
                aria-label={triggerTooltip}
                aria-expanded={open}
                className={cn(
                  "group/model-trigger min-w-0 max-w-[230px] shrink justify-between whitespace-nowrap",
                  open && "bg-accent text-foreground"
                )}
              >
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  {resolvedProviderLogo && (
                    <ProviderLogo
                      provider={resolvedProviderLogo}
                      size={16}
                      className="h-4 w-4 shrink-0"
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate text-left">{displayName}</span>
                  {needsAuth && (
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"
                      title="Sign-in required"
                    />
                  )}
                  {effortState.glyph && (
                    <span className="flex shrink-0 items-center gap-1 text-muted-foreground group-hover/model-trigger:text-foreground">
                      {effortState.glyph.special ? (
                        <span className="text-xs font-normal">{effortState.glyph.special}</span>
                      ) : (
                        <EffortGlyph
                          count={effortState.glyph.count}
                          filled={effortState.glyph.filled}
                        />
                      )}
                    </span>
                  )}
                </span>
              </ComposerControl>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="top" className="text-xs">
            {triggerTooltip}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>

      <PopoverContent
        side="top"
        align={align}
        sideOffset={8}
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          searchInputRef.current?.focus({ preventScroll: true })
        }}
        className="w-[min(calc(100vw-2rem),480px)] overflow-hidden rounded-xl border border-border/80 bg-popover p-0 shadow-xl"
      >
        <div
          ref={pickerContentRef}
          data-model-picker-content="true"
          className="flex flex-col overflow-hidden"
        >
          {/* Main split body: Left Icon Rail (w-11) + Right Search & Model List */}
          <div className="flex h-[346px] min-h-0 flex-row overflow-hidden">
            {showSidebar && (
              <ModelPickerSidebar
                selectedTab={selectedTab}
                tabs={sidebarTabs}
                favoriteCount={allFavorites.length}
                onSelectTab={handleSelectSidebarTab}
                onFocusSearch={() => searchInputRef.current?.focus({ preventScroll: true })}
                onManageProviders={() => {
                  setOpen(false)
                  useSettingsModalStore.getState().openSettings("providers")
                }}
              />
            )}

            <div
              className={cn(
                "flex min-h-0 flex-1 flex-col overflow-hidden bg-muted/40",
                showSidebar && "border-l border-border/70"
              )}
            >
              {/* Search Bar + Free & Refresh controls */}
              <div className="shrink-0 px-3 pt-2.5">
                <div className="flex items-center gap-1.5 border-b border-border/70 pb-1.5 transition-colors focus-within:border-ring">
                  <Search
                    aria-hidden="true"
                    className="h-4 w-4 shrink-0 text-muted-foreground/60"
                  />
                  <input
                    ref={searchInputRef}
                    type="text"
                    placeholder="Search models..."
                    value={searchTerm}
                    onChange={(e) => {
                      setSearchTerm(e.target.value)
                      setHighlightedKey(null)
                    }}
                    onKeyDown={handleSearchKeyDown}
                    className="h-6 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground/65"
                  />

                  {searchTerm.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchTerm("")
                        searchInputRef.current?.focus({ preventScroll: true })
                      }}
                      aria-label="Clear search"
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}

                  {hasFreeModelsInScope && (
                    <button
                      type="button"
                      onClick={() => setFreeOnly((prev) => !prev)}
                      aria-pressed={freeOnly}
                      title="Show only free ($0) models"
                      className={cn(
                        "h-6 shrink-0 rounded-md border px-2 text-2xs font-medium transition-colors",
                        freeOnly
                          ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                          : "border-transparent text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground"
                      )}
                    >
                      Free
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => void handleRefresh()}
                    disabled={isRefreshingNow}
                    title={
                      activeBucket?.acpAgent
                        ? "Refresh API models & probe ACP agent"
                        : "Refresh models & metadata"
                    }
                    aria-label="Refresh models"
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground disabled:opacity-50"
                  >
                    <RefreshCw className={cn("h-3.5 w-3.5", isRefreshingNow && "animate-spin")} />
                  </button>
                </div>
              </div>

              {/* Compact active tab header & count */}
              <div className="flex shrink-0 items-center justify-between px-3 pt-1.5 pb-1 text-2xs font-medium text-muted-foreground">
                <span>
                  {currentScopeTitle}
                  {visibleModels.length > 0 && (
                    <span className="ml-1.5 font-normal tabular-nums text-muted-foreground/70">
                      ({visibleModels.length})
                    </span>
                  )}
                </span>
                {isSearching && (
                  <span className="text-3xs font-normal text-muted-foreground/70">
                    All providers
                  </span>
                )}
              </div>

              {/* Scrollable Model List with ACP-on-top subheadings */}
              <div className="relative min-h-0 flex-1 overflow-hidden">
                {scrollFade.top && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 top-0 z-10 h-4 bg-gradient-to-b from-popover/85 to-transparent"
                  />
                )}
                {scrollFade.bottom && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-5 bg-gradient-to-t from-popover/85 to-transparent"
                  />
                )}

                <div
                  ref={listViewportRef}
                  role="listbox"
                  aria-label={currentScopeTitle}
                  onScroll={updateScrollFade}
                  className="h-full overflow-x-hidden overflow-y-auto overscroll-contain px-1.5 pb-1.5"
                >
                  {visibleModels.length === 0 ? (
                    <div className="flex h-full items-center justify-center px-4 text-center text-xs text-muted-foreground">
                      {isSearching
                        ? "No models match your search."
                        : selectedTab === "favorites"
                          ? "No favorites yet — click the star on any model to pin it here."
                          : "No models available. Configure an API key, run Ollama locally, or enable an ACP agent in Providers."}
                    </div>
                  ) : (
                    <div className="flex flex-col gap-0.5">
                      {sections.map((section, sectionIdx) => {
                        const agentNeedsAuth =
                          section.acpAgent?.authStatus?.status === "unauthenticated"
                        return (
                          <React.Fragment key={section.id}>
                            {sectionIdx > 0 && (
                              <div className="my-1 mx-2 border-b border-border/60" />
                            )}
                            {section.title && (
                              <div className="flex items-center justify-between gap-2 px-2 pt-1 pb-0.5">
                                <span className="text-3xs font-semibold uppercase tracking-wider text-muted-foreground/75">
                                  {section.title}
                                </span>
                                {agentNeedsAuth && section.acpAgent && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setOpen(false)
                                      useSettingsModalStore
                                        .getState()
                                        .openSettings("providers", section.acpAgent!.id)
                                    }}
                                    className="rounded px-1.5 py-0.5 text-3xs font-medium text-amber-600 hover:bg-amber-500/15 dark:text-amber-400"
                                  >
                                    Sign in
                                  </button>
                                )}
                              </div>
                            )}
                            {section.models.map((model) => {
                              const key = modelItemKey(model)
                              const fav = isPinned(model.provider, model.model_id)
                              return (
                                <ModelListRow
                                  key={`${section.id}-${key}`}
                                  itemKey={key}
                                  model={model}
                                  providerLabel={getProviderDisplayName(
                                    model.provider,
                                    externalAgentLabels
                                  )}
                                  isSelected={isRowSelected(model)}
                                  isHighlighted={activeHighlightedKey === key}
                                  isFavorite={fav}
                                  favoriteStarOnHover={selectedTab === "favorites" && !isSearching}
                                  showProviderName={isSearching || selectedTab === "favorites"}
                                  onHighlight={setHighlightedKey}
                                  onSelect={handleSelectModel}
                                  onToggleFavorite={handleToggleFavorite}
                                />
                              )
                            })}
                          </React.Fragment>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Bottom Thinking Effort row (shared by both built-in models and external ACP agents) */}
          {effortState.supported && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 bg-muted/40 px-3 py-2">
              <div className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Brain className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                <span>Thinking Effort</span>
              </div>
              <div
                role="radiogroup"
                aria-label="Thinking Effort"
                className="flex flex-wrap items-center rounded-lg bg-input/45 p-0.5"
              >
                {effortState.options.map((opt) => {
                  const checked = effortState.activeValue === opt.value
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      onClick={() => handleSelectEffortValue(opt.value)}
                      className={cn(
                        "flex h-6 cursor-pointer items-center justify-center rounded-md px-2 text-xs outline-none transition-colors",
                        "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        checked
                          ? "bg-background/90 font-medium text-foreground shadow-xs dark:bg-accent"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      {opt.label}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
