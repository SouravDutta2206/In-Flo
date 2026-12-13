import type {
  AcpConfigOption,
  AgentCapabilities,
  AgentKind,
  AgentSlashCommand,
  ExternalAgentConfig,
} from "@/shared/contracts/agents/configuration"
import type { AgentAuthDriverKind, AgentAuthStatus } from "@/shared/contracts/agents/authentication"
import { dynamicUpdate, stmt } from "@/server/db/core/statements"
import { getDb } from "@/server/db/core/connection"
import { safeJsonParse, toInt, toJson, toOptJson } from "@/server/db/core/serialization"

// ── External Agents ──────────────────────────────────────────────────────────

type CapabilitiesCacheBlob = {
  capabilities?: AgentCapabilities | null
  advertisedConfigOptions?: AcpConfigOption[]
  advertisedSlashCommands?: AgentSlashCommand[]
  binaryDetected?: boolean
  binaryVersion?: string | null
}

type ExternalAgentRow = {
  id: string
  name: string
  kind: string
  command: string
  args_json: string
  env_json: string
  secret_env_keys_json: string
  auth_driver: string
  auth_method_id: string | null
  auth_config_json: string
  auth_status_json: string | null
  enabled: number
  is_preset: number
  icon: string | null
  default_model: string | null
  capabilities_cache_json: string | null
  last_probed_at: string | null
  created_at: string
  updated_at: string
}

function mapExternalAgent(r: ExternalAgentRow): ExternalAgentConfig {
  const cache = safeJsonParse<CapabilitiesCacheBlob>(r.capabilities_cache_json, {})
  return {
    id: r.id,
    name: r.name,
    kind: (r.kind === "native_claude" || r.kind === "native_codex" ? r.kind : "acp") as Exclude<
      AgentKind,
      "builtin"
    >,
    command: r.command,
    args: safeJsonParse<string[]>(r.args_json, []),
    env: safeJsonParse<Record<string, string>>(r.env_json, {}),
    secretEnvKeys: safeJsonParse<string[]>(r.secret_env_keys_json, []),
    authDriver: (r.auth_driver || "opencode") as AgentAuthDriverKind,
    authMethodId: r.auth_method_id ?? null,
    authConfig: safeJsonParse<Record<string, string>>(r.auth_config_json, {}),
    authStatus: safeJsonParse<AgentAuthStatus | null>(r.auth_status_json, null),
    enabled: Boolean(r.enabled),
    isPreset: Boolean(r.is_preset),
    icon: r.icon ?? null,
    defaultModel: r.default_model ?? null,
    capabilities: cache.capabilities ?? null,
    advertisedConfigOptions: Array.isArray(cache.advertisedConfigOptions)
      ? cache.advertisedConfigOptions
      : [],
    advertisedSlashCommands: Array.isArray(cache.advertisedSlashCommands)
      ? cache.advertisedSlashCommands
      : [],
    lastProbedAt: r.last_probed_at ?? null,
    binaryDetected: cache.binaryDetected,
    binaryVersion: cache.binaryVersion ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function listExternalAgents(): ExternalAgentConfig[] {
  return (
    stmt(
      getDb(),
      "SELECT * FROM external_agents ORDER BY is_preset DESC, created_at ASC"
    ).all() as unknown as ExternalAgentRow[]
  ).map(mapExternalAgent)
}

export function getExternalAgent(agentId: string): ExternalAgentConfig | null {
  const row = stmt(getDb(), "SELECT * FROM external_agents WHERE id = ?").get(agentId) as
    ExternalAgentRow | undefined
  return row ? mapExternalAgent(row) : null
}

export function updateExternalAgent(
  agentId: string,
  updates: {
    name?: string
    command?: string
    args?: string[]
    env?: Record<string, string>
    secretEnvKeys?: string[]
    authDriver?: AgentAuthDriverKind
    authMethodId?: string | null
    authConfig?: Record<string, string>
    authStatus?: AgentAuthStatus | null
    enabled?: boolean
    defaultModel?: string | null
    capabilities?: AgentCapabilities | null
    advertisedConfigOptions?: AcpConfigOption[]
    advertisedSlashCommands?: AgentSlashCommand[]
    binaryDetected?: boolean
    binaryVersion?: string | null
    lastProbedAt?: string | null
  }
): ExternalAgentConfig | null {
  const db = getDb()
  let capabilitiesCacheJson: string | undefined
  if (
    updates.capabilities !== undefined ||
    updates.advertisedConfigOptions !== undefined ||
    updates.advertisedSlashCommands !== undefined ||
    updates.binaryDetected !== undefined ||
    updates.binaryVersion !== undefined
  ) {
    const existing = stmt(db, "SELECT capabilities_cache_json FROM external_agents WHERE id = ?").get(
      agentId
    ) as { capabilities_cache_json: string | null } | undefined
    if (!existing) return null
    const prev = safeJsonParse<CapabilitiesCacheBlob>(existing.capabilities_cache_json, {})
    capabilitiesCacheJson = JSON.stringify({
      capabilities: updates.capabilities !== undefined ? updates.capabilities : (prev.capabilities ?? null),
      advertisedConfigOptions:
        updates.advertisedConfigOptions !== undefined
          ? updates.advertisedConfigOptions
          : (prev.advertisedConfigOptions ?? []),
      advertisedSlashCommands:
        updates.advertisedSlashCommands !== undefined
          ? updates.advertisedSlashCommands
          : (prev.advertisedSlashCommands ?? []),
      binaryDetected: updates.binaryDetected !== undefined ? updates.binaryDetected : prev.binaryDetected,
      binaryVersion:
        updates.binaryVersion !== undefined ? updates.binaryVersion : (prev.binaryVersion ?? null),
    })
  }

  const row = dynamicUpdate<typeof updates & { capabilitiesCacheJson?: string }, ExternalAgentRow>(
    db,
    "external_agents",
    "id",
    agentId,
    { ...updates, capabilitiesCacheJson },
    {
      name: "name",
      command: "command",
      args: ["args_json", toJson],
      env: ["env_json", toJson],
      secretEnvKeys: ["secret_env_keys_json", (v) => JSON.stringify(Array.from(new Set(v)))],
      authDriver: "auth_driver",
      authMethodId: "auth_method_id",
      authConfig: ["auth_config_json", toJson],
      authStatus: ["auth_status_json", toOptJson],
      enabled: ["enabled", toInt],
      defaultModel: "default_model",
      lastProbedAt: "last_probed_at",
      capabilitiesCacheJson: "capabilities_cache_json",
    },
    { touchUpdatedAt: true, returning: "*" }
  )
  return row ? mapExternalAgent(row) : null
}
