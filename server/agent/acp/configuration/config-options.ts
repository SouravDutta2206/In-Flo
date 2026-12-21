import { filterAcpModeOption } from "@/shared/agents/acp-mode-mapping"
import { deduplicateCommands, parseSlashCommand } from "@/shared/chat/slash-commands"
import type { PooledAcpSession } from "@/server/agent/acp/sessions/session-pool"
import { mapConcurrent } from "@/server/infrastructure/async-lock"
import { fetchOllamaModelMetadata, getCachedOllamaModelMetadata } from "@/server/llm/adapters/ollama-stream"
import { findPiCatalogModel, getOllamaBaseUrl } from "@/server/llm/adapters/pi-adapter"
import {
  getCachedModelsDevVisionSync,
  getModelsDevCatalog,
  lookupModelsDevVisionSync,
} from "@/server/llm/catalog/models-dev"
import type {
  AcpConfigOption,
  AgentCapabilities,
  AgentSlashCommand,
} from "@/shared/contracts/agents/configuration"

export function parseAcpCapabilities(
  initResponse: Record<string, unknown>,
  supportedPermissionModes: string[] = []
): AgentCapabilities {
  const caps = (initResponse.agentCapabilities || {}) as Record<string, unknown>
  const promptCaps = (caps.promptCapabilities || {}) as Record<string, unknown>
  const sessionCaps = (caps.sessionCapabilities || {}) as Record<string, unknown>
  return {
    supportsImagePrompts: Boolean(promptCaps.image),
    supportsPersistentSession: true,
    supportsNativeResume: Boolean(sessionCaps.resume),
    supportsSessionLoad: Boolean(caps.loadSession),
    supportsMidTurnSteer: true,
    supportsModelSwitchInSession: true,
    supportsModeSwitchInSession: true,
    supportsNativeHistoryInjection: false,
    supportsNativeRollback: false,
    supportedPermissionModes,
  }
}

function splitModelId(modelId: string) {
  const idx = modelId.indexOf("/")
  if (idx <= 0 || idx === modelId.length - 1) return null
  return { provider: modelId.slice(0, idx).toLowerCase(), rest: modelId.slice(idx + 1) }
}

function resolveNonOllamaOpenCodeVisionSync(provider: string, rest: string): boolean | undefined {
  const fromDev = lookupModelsDevVisionSync(provider, rest)
  if (fromDev !== undefined) return fromDev
  if (provider === "openrouter") {
    const sub = splitModelId(rest)
    if (sub) {
      const fromSubDev = lookupModelsDevVisionSync(sub.provider, sub.rest)
      if (fromSubDev !== undefined) return fromSubDev
    }
  }
  const fromPi = findPiCatalogModel(provider, rest)
  if (fromPi) return Boolean(fromPi.input?.includes("image"))
  if (provider === "openrouter") {
    const sub = splitModelId(rest)
    if (sub) {
      const fromSubPi = findPiCatalogModel(sub.provider, sub.rest)
      if (fromSubPi) return Boolean(fromSubPi.input?.includes("image"))
    }
  }
  return undefined
}

export function resolveOpenCodeModelVisionSync(modelId: string): boolean | undefined {
  const model = splitModelId(modelId)
  if (!model) return undefined
  if (model.provider !== "ollama") return resolveNonOllamaOpenCodeVisionSync(model.provider, model.rest)
  const cached = getCachedOllamaModelMetadata(getOllamaBaseUrl(), model.rest)
  return cached?.probed === false ? undefined : cached?.supportsVision
}

export async function resolveOpenCodeModelVision(modelId: string): Promise<boolean | undefined> {
  const model = splitModelId(modelId)
  if (!model) return undefined
  if (model.provider !== "ollama") {
    const immediate = resolveNonOllamaOpenCodeVisionSync(model.provider, model.rest)
    if (immediate !== undefined) return immediate
    if (!getCachedModelsDevVisionSync()) {
      await getModelsDevCatalog().catch(() => ({}))
      return resolveNonOllamaOpenCodeVisionSync(model.provider, model.rest)
    }
    return undefined
  }
  const baseUrl = getOllamaBaseUrl()
  const meta =
    getCachedOllamaModelMetadata(baseUrl, model.rest) ?? (await fetchOllamaModelMetadata(baseUrl, model.rest))
  return meta.probed === false ? undefined : meta.supportsVision
}

const isModelOption = (opt: AcpConfigOption) => opt.category === "model" || opt.id === "model"
type AcpChoice = AcpConfigOption["options"][number]

function withVision(choice: AcpChoice, supportsImage: boolean | undefined): AcpChoice {
  if (supportsImage !== undefined) return { ...choice, supportsImage }
  if (!("supportsImage" in choice)) return choice
  const copy = { ...choice }
  delete copy.supportsImage
  return copy
}

export function enrichAcpConfigOptionsVisionSync(
  authDriver: string | undefined,
  options: AcpConfigOption[]
): AcpConfigOption[] {
  if (authDriver !== "opencode") return options
  return options.map((opt) =>
    isModelOption(opt)
      ? {
          ...opt,
          options: opt.options.map((choice) =>
            withVision(choice, resolveOpenCodeModelVisionSync(choice.value))
          ),
        }
      : opt
  )
}

export async function enrichAcpConfigOptionsVision(
  authDriver: string | undefined,
  options: AcpConfigOption[]
): Promise<AcpConfigOption[]> {
  if (authDriver !== "opencode") return options
  const hasNonOllamaModels = options.some(
    (opt) =>
      isModelOption(opt) &&
      opt.options.some((choice) => {
        const parsed = splitModelId(choice.value)
        return Boolean(parsed && parsed.provider !== "ollama")
      })
  )
  if (hasNonOllamaModels && !getCachedModelsDevVisionSync()) {
    await getModelsDevCatalog().catch(() => ({}))
  }
  return Promise.all(
    options.map(async (opt) => {
      if (!isModelOption(opt)) return opt
      const choices = await mapConcurrent(opt.options, 4, async (choice) =>
        withVision(choice, await resolveOpenCodeModelVision(choice.value))
      )
      return { ...opt, options: choices }
    })
  )
}

export async function resolveActiveAcpModelSupportsImage(
  agent: { authDriver?: string },
  session: Pick<PooledAcpSession, "configOptions">,
  fallbackModelId?: string
): Promise<boolean | undefined> {
  if (agent.authDriver !== "opencode") return undefined
  while (true) {
    const modelOpt = session.configOptions.find(isModelOption)
    const activeModelId = modelOpt?.currentValue || fallbackModelId || ""
    const choice = modelOpt?.options.find((c) => c.value === activeModelId)
    if (typeof choice?.supportsImage === "boolean") return choice.supportsImage
    const supportsImage = await resolveOpenCodeModelVision(activeModelId)
    // The agent can update the selected model while an Ollama capability probe is in flight.
    if (session.configOptions.find(isModelOption) === modelOpt) return supportsImage
  }
}

const pushChoice = (target: AcpConfigOption["options"], item: Record<string, unknown>) => {
  if (typeof item.value === "string") {
    target.push({
      value: item.value,
      name: typeof item.name === "string" ? item.name : item.value,
      description: typeof item.description === "string" ? item.description : undefined,
    })
  }
}

export function normalizeConfigOptions(rawResponse: Record<string, unknown>): AcpConfigOption[] {
  const out: AcpConfigOption[] = []

  if (Array.isArray(rawResponse.configOptions)) {
    for (const opt of rawResponse.configOptions as Array<Record<string, unknown>>) {
      if (!opt || typeof opt.id !== "string") continue
      const optionsArr: AcpConfigOption["options"] = []
      if (Array.isArray(opt.options)) {
        for (const item of opt.options as Array<Record<string, unknown>>) {
          if (!item) continue
          if (typeof item.value === "string") pushChoice(optionsArr, item)
          else if (Array.isArray(item.options)) {
            for (const nested of item.options as Array<Record<string, unknown>>)
              if (nested) pushChoice(optionsArr, nested)
          }
        }
      }
      out.push({
        id: opt.id,
        name: typeof opt.name === "string" ? opt.name : opt.id,
        category: typeof opt.category === "string" ? opt.category : undefined,
        currentValue: typeof opt.currentValue === "string" ? opt.currentValue : "",
        options: optionsArr,
      })
    }
  }

  const modes = rawResponse.modes as
    | { currentModeId?: string; availableModes?: Array<{ id: string; name?: string; description?: string }> }
    | undefined
  if (modes?.availableModes?.length && !out.some((o) => o.category === "mode" || o.id === "mode")) {
    out.push({
      id: "mode",
      name: "Mode",
      category: "mode",
      currentValue: modes.currentModeId || modes.availableModes[0].id,
      options: modes.availableModes.map((m) => ({
        value: m.id,
        name: m.name || m.id,
        description: m.description,
      })),
    })
  }

  const models = rawResponse.models as
    | {
        currentModelId?: string
        availableModels?: Array<{ modelId?: string; id?: string; name?: string; description?: string }>
      }
    | undefined
  if (models?.availableModels?.length && !out.some((o) => o.category === "model" || o.id === "model")) {
    out.push({
      id: "model",
      name: "Model",
      category: "model",
      currentValue: models.currentModelId || "",
      options: models.availableModels
        .filter((m) => Boolean(m.modelId || m.id))
        .map((m) => ({
          value: String(m.modelId || m.id),
          name: m.name || String(m.modelId || m.id),
          description: m.description,
        })),
    })
  }

  return out.map(filterAcpModeOption)
}

export function hasLegacyModesWithoutConfigOption(rawResponse: Record<string, unknown>): boolean {
  const hasNative =
    Array.isArray(rawResponse.configOptions) &&
    (rawResponse.configOptions as Array<Record<string, unknown>>).some(
      (o) => o && (o.category === "mode" || o.id === "mode")
    )
  if (hasNative) return false
  const modes = rawResponse.modes as { availableModes?: unknown[] } | undefined
  return Boolean(modes?.availableModes?.length)
}

export async function applySessionConfigOption(
  pooled: PooledAcpSession,
  configId: string,
  value: string,
  authDriver?: string
): Promise<boolean> {
  if (!value || !pooled.nativeSessionId) return false
  const existing = pooled.configOptions.find((o) => o.id === configId)
  if ((existing?.category === "model" || configId === "model") && value === "default") return false
  if (existing && existing.options.length > 0 && !existing.options.some((x) => x.value === value))
    return false
  if (existing?.currentValue === value) return false

  const updatesBefore = pooled.configOptionUpdates
  let setRes: Record<string, unknown> | null = null
  const setLegacyMode = () =>
    pooled.connection.agent.request("session/set_mode", { sessionId: pooled.nativeSessionId!, modeId: value })

  try {
    if (configId === "mode" && pooled.usesLegacyModeMethod) {
      await setLegacyMode()
    } else {
      try {
        setRes = (await pooled.connection.agent.request("session/set_config_option", {
          sessionId: pooled.nativeSessionId,
          configId,
          value,
        })) as unknown as Record<string, unknown>
      } catch (err) {
        if (configId === "mode") {
          await setLegacyMode()
          pooled.usesLegacyModeMethod = true
        } else throw err
      }
    }
  } catch (err) {
    console.warn(`[In-Flo ACP] Skipping unsupported config option ${configId}=${value}:`, err)
    return false
  }

  if (pooled.configOptionUpdates !== updatesBefore) return false
  const refreshed = setRes ? normalizeConfigOptions(setRes) : []
  if (refreshed.length > 0) {
    const enriched = await enrichAcpConfigOptionsVision(authDriver, refreshed)
    if (pooled.configOptionUpdates !== updatesBefore) return false
    pooled.configOptions = enriched
    return true
  }
  if (existing) {
    pooled.configOptions = pooled.configOptions.map((o) =>
      o.id === configId ? { ...o, currentValue: value } : o
    )
    return true
  }
  return false
}

export function normalizeAcpAvailableCommands(raw: unknown): AgentSlashCommand[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).availableCommands)
      ? ((raw as Record<string, unknown>).availableCommands as unknown[])
      : []

  const out: AgentSlashCommand[] = []
  for (const item of list) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    const token = typeof rec.name === "string" ? rec.name.trim().replace(/^\/+/, "") : ""
    const rawName = token.replace(/^\$/, "")
    const meta = rec._meta as Record<string, unknown> | undefined
    const isSkill =
      rawName !== token || rec.source === "skill" || meta?.["cognition.ai/category"] === "Skills"

    if (!rawName || parseSlashCommand("/" + rawName)?.rawName !== rawName) continue

    const description = typeof rec.description === "string" ? rec.description.trim() : ""
    const inputObj =
      rec.input && typeof rec.input === "object" ? (rec.input as Record<string, unknown>) : null
    const inputHint = typeof inputObj?.hint === "string" ? inputObj.hint.trim() : ""

    out.push({
      name: rawName,
      ...(isSkill ? { kind: "skill" as const } : {}),
      ...(token !== rawName ? { wireName: token } : {}),
      ...(description ? { description } : {}),
      ...(inputHint ? { inputHint } : {}),
    })
  }
  return deduplicateCommands(out)
}
