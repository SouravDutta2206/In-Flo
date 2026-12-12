import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"

type AgentSelectionOptions = Pick<
  ChatState,
  | "currentThreadRef"
  | "selectedAgentIdRef"
  | "setSelectedAgentIdState"
  | "setLiveConfigOptions"
  | "setAgentConfigOverrides"
  | "setAuthRequiredBanner"
  | "setCurrentThread"
>

export function useAgentSelection({
  currentThreadRef,
  selectedAgentIdRef,
  setSelectedAgentIdState,
  setLiveConfigOptions,
  setAgentConfigOverrides,
  setAuthRequiredBanner,
  setCurrentThread,
}: AgentSelectionOptions) {
  const setSelectedAgentId = useCallback(
    (agentId: string, initialOverrides?: Record<string, string>) => {
      const switchingAgent = agentId !== selectedAgentIdRef.current
      setSelectedAgentIdState(agentId)
      if (switchingAgent) {
        setLiveConfigOptions([])
        setAgentConfigOverrides(initialOverrides ? { ...initialOverrides } : {})
        setAuthRequiredBanner(null)
      } else if (initialOverrides) {
        setAgentConfigOverrides((prev) => ({ ...prev, ...initialOverrides }))
      }
      const cur = currentThreadRef.current
      if (switchingAgent && cur && !cur.ephemeral && cur.space === "code") {
        setCurrentThread((prev) => (prev && prev.id === cur.id ? { ...prev, activeAgentId: agentId } : prev))
        void fetch(`/api/threads/${cur.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ activeAgentId: agentId }),
        }).catch(() => {})
      }
    },
    [
      currentThreadRef,
      selectedAgentIdRef,
      setAgentConfigOverrides,
      setAuthRequiredBanner,
      setCurrentThread,
      setLiveConfigOptions,
      setSelectedAgentIdState,
    ]
  )

  const setAgentConfigOverride = useCallback(
    (configId: string, value: string) => {
      setAgentConfigOverrides((prev) => ({ ...prev, [configId]: value }))
    },
    [setAgentConfigOverrides]
  )

  const dismissAuthRequiredBanner = useCallback(() => setAuthRequiredBanner(null), [setAuthRequiredBanner])
  return { setSelectedAgentId, setAgentConfigOverride, dismissAuthRequiredBanner }
}
