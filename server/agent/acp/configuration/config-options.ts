import { filterAcpModeOption } from "@/shared/agents/acp-mode-mapping"
import { deduplicateCommands, parseSlashCommand } from "@/shared/chat/slash-commands"
import type { PooledAcpSession } from "@/server/agent/acp/sessions/session-pool"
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
  const sessionCaps = (caps.sessionCapabilities || {}) as Record<string, unknown>
  return {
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
  value: string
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
    pooled.configOptions = refreshed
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
