import {
  getHybridFamilyForAgent,
  getHybridFamilyForApiProvider,
  isHybridApiKeyMethod,
  OPENCODE_SHARED_API_KEY_MAP,
  OPENCODE_SHARED_KEYS_METHOD_ID,
} from "@/lib/provider-families"
import {
  getProviderApiKey,
  listExternalAgents,
  updateExternalAgent,
} from "@/server/db"
import {
  getAgentSecretEnvValue,
  setAgentSecretEnvValue,
} from "@/server/agent/auth/secret-store"
import type { ExternalAgentConfig } from "@/types/agent"

/**
 * Resolves the single shared API key for a hybrid provider family (Gemini / OpenAI / Anthropic).
 * Reads from SQLite `providers.api_key` first, falling back to any legacy per-agent SecretStore entry.
 */
export function resolveSharedProviderApiKey(
  agent: Pick<ExternalAgentConfig, "id" | "authDriver">
): string | null {
  const family = getHybridFamilyForAgent(agent.id, agent.authDriver)
  if (!family) return null

  const providerKey = getProviderApiKey(family.apiProvider).trim()
  if (providerKey) return providerKey

  const legacySecret = getAgentSecretEnvValue(agent.id, family.apiKeyEnvVar)?.trim()
  return legacySecret || null
}

/**
 * Collects all saved In-Flo API keys that OpenCode understands as environment variables.
 */
export function getSharedOpenCodeApiKeyEnv(): {
  env: Record<string, string>
  providers: string[]
} {
  const env: Record<string, string> = {}
  const providers: string[] = []
  for (const entry of OPENCODE_SHARED_API_KEY_MAP) {
    const key = getProviderApiKey(entry.apiProvider).trim()
    if (key) {
      env[entry.envVar] = key
      providers.push(entry.apiProvider)
    }
  }
  return { env, providers }
}

/**
 * Keeps linked external ACP agents (and OpenCode when in shared-API-keys mode) synchronized
 * whenever a provider API key is saved or cleared in Settings -> Providers.
 */
export async function syncAgentsForApiKeyChange(
  apiProvider: string,
  cleared: boolean
): Promise<void> {
  const normProvider = apiProvider.trim().toLowerCase()
  const family = getHybridFamilyForApiProvider(normProvider)
  const isOpenCodeMapped = OPENCODE_SHARED_API_KEY_MAP.some(
    (entry) => entry.apiProvider === normProvider
  )
  if (!family && !isOpenCodeMapped) return

  const agents = listExternalAgents()
  const affectedSessionAgentIds = new Set<string>()
  const probeTargets: string[] = []

  for (const agent of agents) {
    if (family && getHybridFamilyForAgent(agent.id, agent.authDriver)?.familyId === family.familyId) {
      if (cleared) {
        setAgentSecretEnvValue(agent.id, family.apiKeyEnvVar, null)
        if (agent.secretEnvKeys.includes(family.apiKeyEnvVar)) {
          updateExternalAgent(agent.id, {
            secretEnvKeys: agent.secretEnvKeys.filter((k) => k !== family.apiKeyEnvVar),
          })
        }
        if (agent.authDriver === "codex_cli" || agent.authDriver === "codex_chatgpt") {
          const { clearCodexAuthFileApiKey } = await import("@/server/agent/auth/codex-auth")
          clearCodexAuthFileApiKey(agent)
        }
      }
      if (isHybridApiKeyMethod(family, agent.authMethodId)) {
        affectedSessionAgentIds.add(agent.id)
        probeTargets.push(agent.id)
      }
    }

    if (
      isOpenCodeMapped &&
      agent.authDriver === "opencode" &&
      agent.authMethodId === OPENCODE_SHARED_KEYS_METHOD_ID
    ) {
      affectedSessionAgentIds.add(agent.id)
      probeTargets.push(agent.id)
    }
  }

  if (affectedSessionAgentIds.size > 0) {
    const { getAgentAuthService } = await import("@/server/agent/auth/auth-service")
    await getAgentAuthService().stopSessionsForAgents(affectedSessionAgentIds).catch(() => {})
  }

  if (probeTargets.length > 0) {
    // Dynamic import avoids circular init between auth-service <-> drivers <-> shared-api-keys
    const { probeExternalAgentPassive } = await import("@/server/agent/registry")
    await Promise.all(probeTargets.map((id) => probeExternalAgentPassive(id).catch(() => null)))
  }
}
