import {
  getHybridFamilyForAgent,
  getHybridFamilyForApiProvider,
  isHybridApiKeyMethod,
  OPENCODE_SHARED_API_KEY_MAP,
  OPENCODE_SHARED_KEYS_METHOD_ID,
} from "@/shared/providers/provider-families"
import { getProviderApiKey, listExternalAgents, updateExternalAgent } from "@/server/db"
import { getAgentSecretEnvValue, setAgentSecretEnvValue } from "@/server/agent/auth/credentials/secret-store"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

export function resolveSharedProviderApiKey(
  agent: Pick<ExternalAgentConfig, "id" | "authDriver">
): string | null {
  const family = getHybridFamilyForAgent(agent.id, agent.authDriver)
  if (!family) return null
  return (
    getProviderApiKey(family.apiProvider).trim() ||
    getAgentSecretEnvValue(agent.id, family.apiKeyEnvVar)?.trim() ||
    null
  )
}

export function getSharedOpenCodeApiKeyEnv(): { env: Record<string, string>; providers: string[] } {
  const env: Record<string, string> = {},
    providers: string[] = []
  for (const entry of OPENCODE_SHARED_API_KEY_MAP) {
    const key = getProviderApiKey(entry.apiProvider).trim()
    if (key) {
      env[entry.envVar] = key
      providers.push(entry.apiProvider)
    }
  }
  return { env, providers }
}

export async function syncAgentsForApiKeyChange(apiProvider: string, cleared: boolean): Promise<void> {
  const normProvider = apiProvider.trim().toLowerCase()
  const family = getHybridFamilyForApiProvider(normProvider)
  const isOpenCodeMapped = OPENCODE_SHARED_API_KEY_MAP.some((entry) => entry.apiProvider === normProvider)
  if (!family && !isOpenCodeMapped) return

  const affectedSessionAgentIds = new Set<string>()
  const probeTargets: string[] = []

  for (const agent of listExternalAgents()) {
    if (family && getHybridFamilyForAgent(agent.id, agent.authDriver)?.familyId === family.familyId) {
      if (cleared) {
        setAgentSecretEnvValue(agent.id, family.apiKeyEnvVar, null)
        if (agent.secretEnvKeys.includes(family.apiKeyEnvVar)) {
          updateExternalAgent(agent.id, {
            secretEnvKeys: agent.secretEnvKeys.filter((k) => k !== family.apiKeyEnvVar),
          })
        }
        if (agent.authDriver === "codex_cli" || agent.authDriver === "codex_chatgpt") {
          const { clearCodexAuthFileApiKey } = await import("@/server/agent/auth/providers/codex/codex-auth")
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
    await getAgentAuthService()
      .stopSessionsForAgents(affectedSessionAgentIds)
      .catch(() => {})
  }
  if (probeTargets.length > 0) {
    const { probeExternalAgentPassive } = await import("@/server/agent/registry")
    await Promise.all(probeTargets.map((id) => probeExternalAgentPassive(id).catch(() => null)))
  }
}
