import type { Thread } from "@/shared/contracts/threads"
import type { WorkspaceSpace } from "@/shared/contracts/projects"
import { useMemo, useCallback } from "react"
import type { AcpConfigOption, ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

interface ExternalCatalogOptions {
  activeSpace: WorkspaceSpace
  currentThread: Thread | null
  externalAgents: ExternalAgentConfig[]
  selectedAgentId: string
  activeAgentConfigOptions: AcpConfigOption[]
}

export function useExternalCatalog({
  activeSpace,
  currentThread,
  externalAgents,
  selectedAgentId,
  activeAgentConfigOptions,
}: ExternalCatalogOptions) {
  const canUseExternalAgents = activeSpace === "code" && !currentThread?.ephemeral

  const enabledExternalAgents = useMemo<ExternalAgentConfig[]>(
    () => (canUseExternalAgents ? externalAgents.filter((a) => a.enabled) : []),
    [canUseExternalAgents, externalAgents]
  )

  const activeExternalAgent = useMemo<ExternalAgentConfig | null>(
    () =>
      canUseExternalAgents && selectedAgentId !== "builtin"
        ? (enabledExternalAgents.find((a) => a.id === selectedAgentId) ?? null)
        : null,
    [canUseExternalAgents, enabledExternalAgents, selectedAgentId]
  )

  const isExternalSelected = Boolean(activeExternalAgent)

  const externalAgentLabels = useMemo<Record<string, string>>(() => {
    const map: Record<string, string> = {}
    for (const a of externalAgents) {
      map[a.id] = a.name
    }
    return map
  }, [externalAgents])

  const getAgentConfigOptions = useCallback(
    (agent: ExternalAgentConfig): AcpConfigOption[] => {
      if (agent.id === selectedAgentId && activeAgentConfigOptions.length > 0) {
        return activeAgentConfigOptions
      }
      return agent.advertisedConfigOptions || []
    },
    [activeAgentConfigOptions, selectedAgentId]
  )
  return {
    canUseExternalAgents,
    enabledExternalAgents,
    activeExternalAgent,
    getAgentConfigOptions,
    externalAgentLabels,
    isExternalSelected,
  }
}
