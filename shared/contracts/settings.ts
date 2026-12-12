import type { ThinkingLevel } from "@/shared/contracts/models"
import type { ApprovalPolicy } from "@/shared/contracts/agents/permissions"
import type { CacheRetention } from "@/shared/contracts/agents/configuration"

export type ToolGroup = "web" | "documents" | "coding"

export interface ProviderConfigClient {
  provider: string
  hasKey: boolean
  keyPreview: string
  models: string[]
}

export interface AppSettingsClient {
  providers: ProviderConfigClient[]
  activeModel: string
  activeProvider: string
  thinkingLevel: ThinkingLevel
  geminiFreeTier: boolean
  nvidiaRateLimit: boolean
  defaultWorkspace: string
  approvalPolicy: ApprovalPolicy
  enabledToolGroups: ToolGroup[]
  cacheRetention?: CacheRetention
  idleCompactionEnabled?: boolean
}
