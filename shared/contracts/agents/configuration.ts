import type { AgentAuthDriverKind, AgentAuthStatus } from "@/shared/contracts/agents/authentication"

export type AgentKind = "builtin" | "acp"

export type CacheRetention = "short" | "long" | "none"

export interface AgentCapabilities {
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
  options: Array<{ value: string; name: string; description?: string }>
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
  lastProbedAt?: string | null
  binaryDetected?: boolean
  binaryVersion?: string | null
  createdAt: string
  updatedAt: string
}
