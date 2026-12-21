import type { AgentAuthDriverKind, AgentAuthStatus } from "@/shared/contracts/agents/authentication"

export const BUILTIN_AGENT_ID = "builtin"

export type AgentKind = "builtin" | "acp"

export type ApprovalPolicy = "ask" | "auto-edits" | "auto-all"

export type ApprovalDecision = "allow" | "allow-thread" | "deny"

export type CacheRetention = "short" | "long" | "none"

export interface AgentCapabilities {
  supportsImagePrompts?: boolean
  supportsPersistentSession: boolean
  supportsNativeResume: boolean
  supportsSessionLoad: boolean
  supportsMidTurnSteer: boolean
  supportsModelSwitchInSession: boolean
  supportsModeSwitchInSession: boolean
  supportsNativeHistoryInjection: boolean
  supportsNativeRollback: boolean
  supportedPermissionModes: string[]
}

export interface AcpConfigOption {
  id: string
  name: string
  category?: "model" | "mode" | "thought_level" | string
  currentValue: string
  options: Array<{
    value: string
    name: string
    description?: string
    /** Absent when the model's image input support is unknown. */
    supportsImage?: boolean
  }>
}

export interface AgentSlashCommand {
  name: string
  displayName?: string
  description?: string
  inputHint?: string
  kind?: "command" | "skill"
  skillSource?: "app" | "system" | "personal" | "project"
  /** Original wire token when different from display `name` (e.g. `$skill`). */
  wireName?: string
}

export interface ExternalAgentConfig {
  id: string
  name: string
  kind: Exclude<AgentKind, "builtin">
  command: string
  args: string[]
  env: Record<string, string>
  secretEnvKeys: string[]
  authDriver: AgentAuthDriverKind
  authMethodId?: string | null
  authConfig?: Record<string, string>
  authStatus?: AgentAuthStatus | null
  enabled: boolean
  isPreset: boolean
  icon?: string | null
  defaultModel?: string | null
  capabilities?: AgentCapabilities | null
  advertisedConfigOptions?: AcpConfigOption[]
  advertisedSlashCommands?: AgentSlashCommand[]
  lastProbedAt?: string | null
  binaryDetected?: boolean
  binaryVersion?: string | null
  createdAt: string
  updatedAt: string
}
