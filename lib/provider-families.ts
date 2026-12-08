export interface HybridProviderFamily {
  readonly familyId: "gemini" | "openai" | "anthropic"
  readonly displayName: string
  readonly apiProvider: "gemini" | "openai" | "anthropic"
  readonly apiKeyEnvVar: "GEMINI_API_KEY" | "OPENAI_API_KEY" | "ANTHROPIC_API_KEY"
  readonly stripEnvVarsInAccountMode: readonly string[]
  readonly agentId: "acp:antigravity" | "acp:codex" | "acp:claude"
  readonly authDrivers: readonly string[]
  readonly apiKeyAuthMethodId: string
  readonly defaultAccountAuthMethodId: string
  readonly acpSubheading: string
  readonly apiSubheading: string
}

export const HYBRID_PROVIDER_FAMILIES: readonly HybridProviderFamily[] = [
  {
    familyId: "gemini",
    displayName: "Google Gemini",
    apiProvider: "gemini",
    apiKeyEnvVar: "GEMINI_API_KEY",
    stripEnvVarsInAccountMode: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    agentId: "acp:antigravity",
    authDrivers: ["antigravity"],
    apiKeyAuthMethodId: "gemini-api-key",
    defaultAccountAuthMethodId: "oauth-personal",
    acpSubheading: "Antigravity — ACP",
    apiSubheading: "Gemini API",
  },
  {
    familyId: "openai",
    displayName: "OpenAI",
    apiProvider: "openai",
    apiKeyEnvVar: "OPENAI_API_KEY",
    stripEnvVarsInAccountMode: ["OPENAI_API_KEY"],
    agentId: "acp:codex",
    authDrivers: ["codex_chatgpt", "codex_cli"],
    apiKeyAuthMethodId: "apiKey",
    defaultAccountAuthMethodId: "chatgpt",
    acpSubheading: "Codex — ACP",
    apiSubheading: "OpenAI API",
  },
  {
    familyId: "anthropic",
    displayName: "Anthropic",
    apiProvider: "anthropic",
    apiKeyEnvVar: "ANTHROPIC_API_KEY",
    stripEnvVarsInAccountMode: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
    agentId: "acp:claude",
    authDrivers: ["claude"],
    apiKeyAuthMethodId: "api_key",
    defaultAccountAuthMethodId: "claudeai",
    acpSubheading: "Claude Code — ACP",
    apiSubheading: "Claude API",
  },
] as const

export const OPENCODE_SHARED_API_KEY_MAP: ReadonlyArray<{
  readonly apiProvider: string
  readonly envVar: string
}> = [
  { apiProvider: "openai", envVar: "OPENAI_API_KEY" },
  { apiProvider: "anthropic", envVar: "ANTHROPIC_API_KEY" },
  { apiProvider: "gemini", envVar: "GEMINI_API_KEY" },
  { apiProvider: "openrouter", envVar: "OPENROUTER_API_KEY" },
  { apiProvider: "groq", envVar: "GROQ_API_KEY" },
]

export const OPENCODE_SHARED_KEYS_METHOD_ID = "opencode-shared-api-keys"

export function getHybridFamilyById(familyId: string): HybridProviderFamily | null {
  const lower = familyId.trim().toLowerCase()
  return HYBRID_PROVIDER_FAMILIES.find((f) => f.familyId === lower) ?? null
}

export function getHybridFamilyForApiProvider(apiProvider: string): HybridProviderFamily | null {
  const lower = apiProvider.trim().toLowerCase()
  return HYBRID_PROVIDER_FAMILIES.find((f) => f.apiProvider === lower) ?? null
}

export function getHybridFamilyForAgent(
  agentIdOrDriver: string,
  authDriver?: string
): HybridProviderFamily | null {
  const lowerId = agentIdOrDriver.trim().toLowerCase()
  const lowerDriver = authDriver?.trim().toLowerCase()
  return (
    HYBRID_PROVIDER_FAMILIES.find(
      (f) =>
        f.agentId === lowerId ||
        f.authDrivers.includes(lowerId) ||
        (lowerDriver ? f.authDrivers.includes(lowerDriver) : false)
    ) ?? null
  )
}

/**
 * Maps any built-in provider ID or external ACP agent ID to its unified Model Selector tab ID.
 * Linked ACP agents map to their parent API provider tab (`gemini`, `openai`, `anthropic`).
 */
export function getFamilyIdForProvider(
  providerOrAgentId: string,
  authDriver?: string
): string {
  const family =
    getHybridFamilyForApiProvider(providerOrAgentId) ??
    getHybridFamilyForAgent(providerOrAgentId, authDriver)
  if (family) return family.familyId
  return providerOrAgentId.startsWith("acp:")
    ? providerOrAgentId
    : providerOrAgentId.trim().toLowerCase()
}

export function isHybridApiKeyMethod(
  family: HybridProviderFamily,
  authMethodId?: string | null
): boolean {
  if (!authMethodId) return false
  return authMethodId === family.apiKeyAuthMethodId
}

export function getApiSubheading(providerId: string, fallbackDisplayName?: string): string {
  const family = getHybridFamilyForApiProvider(providerId)
  if (family) return family.apiSubheading
  return fallbackDisplayName ? `${fallbackDisplayName} Models` : `${providerId} Models`
}

export function getAcpSubheading(agentId: string, agentName: string, authDriver?: string): string {
  const family = getHybridFamilyForAgent(agentId, authDriver)
  if (family) return family.acpSubheading
  return `${agentName} — ACP`
}

/**
 * Formats an ACP agent's advertised model option label for display.
 * OpenCode returns labels prefixed with the upstream provider name (e.g.
 * `"OpenCode API / Big Pickle"`, `"DeepSeek / DeepSeek V4 Pro"`). Strip that
 * leading `"<Provider> / "` prefix so the primary title shows just the model
 * name while the full `provider/model` ID remains shown underneath.
 */
export function formatAcpModelDisplayName(
  rawName: string | undefined,
  modelId: string,
  agentIdOrDriver?: string,
  authDriver?: string
): string {
  const trimmed = (rawName || "").trim()
  const isOpenCode =
    authDriver?.trim().toLowerCase() === "opencode" ||
    agentIdOrDriver?.trim().toLowerCase() === "opencode" ||
    agentIdOrDriver?.trim().toLowerCase() === "acp:opencode"

  if (isOpenCode && trimmed) {
    const separatorIdx = trimmed.indexOf(" / ")
    if (separatorIdx !== -1) {
      const bareName = trimmed.slice(separatorIdx + 3).trim()
      if (bareName) return bareName
    }
  }

  return trimmed || modelId
}
