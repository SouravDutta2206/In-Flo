import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"
import { BUILTIN_AGENT_ID } from "@/features/chat/chat-defaults"

type ExternalAgentsOptions = Pick<
  ChatState,
  | "selectedAgentIdRef"
  | "setSelectedAgentIdState"
  | "setLiveConfigOptions"
  | "setAgentConfigOverrides"
  | "setAuthRequiredBanner"
  | "setExternalAgents"
>

export function useExternalAgents({
  selectedAgentIdRef,
  setSelectedAgentIdState,
  setLiveConfigOptions,
  setAgentConfigOverrides,
  setAuthRequiredBanner,
  setExternalAgents,
}: ExternalAgentsOptions) {
  const refreshExternalAgents = useCallback(
    async (probePassive = false) => {
      try {
        const url = probePassive ? "/api/agents?probe=passive" : "/api/agents"
        const res = await fetch(url, { cache: "no-store" })
        if (!res.ok) return
        const data = (await res.json()) as { agents?: ExternalAgentConfig[] }
        if (Array.isArray(data.agents)) {
          const agents = data.agents
          setExternalAgents(agents)
          // Clear cached live session options so newly probed/refreshed advertised models show immediately
          setLiveConfigOptions([])
          // Dismiss stale auth-required banner once its agent becomes authenticated
          setAuthRequiredBanner((prev) => {
            if (!prev) return null
            const match = agents.find((a) => a.id === prev.agentId)
            return match?.authStatus?.status === "authenticated" ? null : prev
          })
          // If the currently selected external agent was disabled, fall back cleanly to built-in
          const curAgentId = selectedAgentIdRef.current
          if (curAgentId !== BUILTIN_AGENT_ID) {
            const curExt = agents.find((a) => a.id === curAgentId)
            if (!curExt || !curExt.enabled) {
              setSelectedAgentIdState(BUILTIN_AGENT_ID)
              setAgentConfigOverrides({})
            }
          }
        }
      } catch (err) {
        console.error("Failed to load external agents:", err)
      }
    },
    [
      selectedAgentIdRef,
      setAgentConfigOverrides,
      setAuthRequiredBanner,
      setExternalAgents,
      setLiveConfigOptions,
      setSelectedAgentIdState,
    ]
  )
  return { refreshExternalAgents }
}
