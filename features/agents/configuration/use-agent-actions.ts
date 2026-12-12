import { useCallback } from "react"
import { toast } from "sonner"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

interface AgentActionsOptions {
  refreshExternalAgents: (probePassive?: boolean) => Promise<void>
  refreshSettings: () => Promise<void>
  setProbingActiveId: React.Dispatch<React.SetStateAction<string | null>>
  secretDrafts: Record<string, { key: string; value: string }>
  setSecretDrafts: React.Dispatch<React.SetStateAction<Record<string, { key: string; value: string }>>>
}

export function useAgentActions({
  refreshExternalAgents,
  refreshSettings,
  setProbingActiveId,
  secretDrafts,
  setSecretDrafts,
}: AgentActionsOptions) {
  const handleToggleEnabled = async (agent: ExternalAgentConfig, enabled: boolean) => {
    const res = await fetch(`/api/agents/${encodeURIComponent(agent.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    })
    if (res.ok) {
      await refreshExternalAgents(false)
      toast.success(`${agent.name} ${enabled ? "enabled" : "disabled"} for Code space`)
    }
  }

  const handleActiveProbe = async (agent: ExternalAgentConfig) => {
    setProbingActiveId(agent.id)
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(agent.id)}/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "active" }),
      })
      const data = await res.json().catch(() => ({}))
      await refreshExternalAgents(false)
      if (!res.ok || data.ok === false) {
        toast.error(data.error || `Probe failed for ${agent.name}`)
      } else {
        const modelCount =
          data.agent?.advertisedConfigOptions?.find(
            (o: { category?: string; id: string }) => o.category === "model" || o.id === "model"
          )?.options?.length ?? 0
        toast.success(
          modelCount > 0
            ? `${agent.name} connected — discovered ${modelCount} model${modelCount > 1 ? "s" : ""}`
            : `${agent.name} connected successfully`
        )
      }
    } finally {
      setProbingActiveId(null)
    }
  }

  const handleSaveSecretEnv = async (agentId: string) => {
    const draft = secretDrafts[agentId]
    if (!draft?.key.trim() || !draft?.value.trim()) {
      toast.error("Provide both an env var name and secret value")
      return
    }
    const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secretEnvUpdates: { [draft.key.trim()]: draft.value.trim() },
      }),
    })
    if (res.ok) {
      setSecretDrafts((prev) => ({ ...prev, [agentId]: { key: "", value: "" } }))
      await refreshExternalAgents(false)
      toast.success(`Stored secret env var ${draft.key.trim()}`)
    }
  }

  const handleDeleteSecretEnv = async (agentId: string, varName: string) => {
    const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secretEnvUpdates: { [varName]: null },
      }),
    })
    if (res.ok) {
      await refreshExternalAgents(false)
      toast.success(`Removed ${varName}`)
    }
  }

  const handleAuthChanged = useCallback(
    (agentId?: string, discoverModels = false) => {
      void (async () => {
        await Promise.all([refreshExternalAgents(true), refreshSettings()])
        // After a fresh sign-in, proactively discover advertised ACP models & effort levels
        if (discoverModels && agentId) {
          await fetch(`/api/agents/${encodeURIComponent(agentId)}/probe`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mode: "active" }),
          }).catch(() => {})
          await refreshExternalAgents(false)
        }
      })()
    },
    [refreshExternalAgents, refreshSettings]
  )
  return {
    handleActiveProbe,
    handleToggleEnabled,
    handleAuthChanged,
    handleDeleteSecretEnv,
    handleSaveSecretEnv,
  }
}
