export type AgentAuthDriverKind = "antigravity" | "claude" | "codex_cli" | "codex_chatgpt" | "opencode"

export interface CredentialBinding {
  owner: "provider" | "inflo"
  key: string
}

export interface AgentAuthStatus {
  status: "authenticated" | "unauthenticated" | "unknown"
  type?: string
  label?: string
  email?: string | null
  canAuthenticate?: boolean
  canLogout?: boolean
  checkedAt?: string
}

export interface AgentAuthMethod {
  id: string
  name: string
  description: string | null
  type: "agent" | "terminal" | "credentials"
  accountEmail?: string
  canRemove?: boolean
  envVarNames?: string[]
  command?: string
  link?: string
}

export type AgentAuthInteraction =
  | {
      type: "browser"
      id: string
      url: string
      requiresConsent: boolean
      acceptsCallback?: boolean
    }
  | {
      type: "deviceCode"
      id: string
      url: string
      userCode: string
    }
  | {
      type: "terminal"
      id: string
      output: string
      outputOffset: number
    }
  | {
      type: "credentials"
      id: string
      fields: Array<{ name: string; label: string; secret: boolean }>
    }

export type AgentAuthResponse =
  | { type: "browser"; action: "accept" | "decline" }
  | { type: "terminal"; data: string; binary?: boolean; size?: { cols: number; rows: number } }
  | { type: "credentials"; values: Record<string, string> }

export interface AgentAuthState {
  agentId: string
  revision?: number
  phase: "idle" | "starting" | "waiting" | "verifying" | "succeeded" | "failed" | "cancelled"
  flowId: string | null
  authorizationUrl: string | null
  expiresAt: string | null
  message: string | null
  methods?: AgentAuthMethod[]
  interaction?: AgentAuthInteraction | null
  credentialOwner?: "provider" | "inflo"
}
