import type { DatabaseSync } from "node:sqlite"
import type { AgentAuthDriverKind } from "@/shared/contracts/agents/authentication"
import type { AgentKind } from "@/shared/contracts/agents/configuration"
import { nowIso } from "@/server/db/core/serialization"
import { stmt } from "@/server/db/core/statements"
export const PRESET_EXTERNAL_AGENTS: Array<{
  id: string
  name: string
  kind: Exclude<AgentKind, "builtin">
  command: string
  args: string[]
  authDriver: AgentAuthDriverKind
  authMethodId: string | null
  icon: string
}> = [
  {
    id: "acp:antigravity",
    name: "Antigravity",
    kind: "acp",
    command: "agy",
    args: ["acp"],
    authDriver: "antigravity",
    authMethodId: "oauth-personal",
    icon: "google",
  },
  {
    id: "acp:codex",
    name: "Codex",
    kind: "acp",
    command: "npx",
    args: ["-y", "@agentclientprotocol/codex-acp"],
    authDriver: "codex_cli",
    authMethodId: "chatgpt",
    icon: "openai",
  },
  {
    id: "acp:claude",
    name: "Claude Code",
    kind: "acp",
    command: "npx",
    args: ["-y", "@agentclientprotocol/claude-agent-acp"],
    authDriver: "claude",
    authMethodId: "claudeai",
    icon: "anthropic",
  },
  {
    id: "acp:opencode",
    name: "OpenCode",
    kind: "acp",
    command: "opencode",
    args: ["acp"],
    authDriver: "opencode",
    authMethodId: null,
    icon: "generic",
  },
]

export function seedPresetExternalAgents(db: DatabaseSync): void {
  const now = nowIso()
  const insert = stmt(
    db,
    `INSERT OR IGNORE INTO external_agents (
      id, name, kind, command, args_json, env_json, secret_env_keys_json,
      auth_driver, auth_method_id, auth_config_json, auth_status_json,
      enabled, is_preset, icon, default_model, capabilities_cache_json,
      last_probed_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, '{}', '[]', ?, ?, '{}', NULL, 0, 1, ?, NULL, NULL, NULL, ?, ?)`
  )
  for (const p of PRESET_EXTERNAL_AGENTS) {
    insert.run(
      p.id,
      p.name,
      p.kind,
      p.command,
      JSON.stringify(p.args),
      p.authDriver,
      p.authMethodId,
      p.icon,
      now,
      now
    )
  }
}
