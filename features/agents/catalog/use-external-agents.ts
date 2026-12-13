import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback, useRef } from "react"
import type { AgentSlashCommand, ExternalAgentConfig } from "@/shared/contracts/agents/configuration"
import { BUILTIN_AGENT_ID } from "@/features/chat/chat-defaults"

type ExternalAgentsOptions = Pick<
  ChatState,
  | "currentThreadRef"
  | "selectedAgentIdRef"
  | "setSelectedAgentIdState"
  | "setLiveConfigOptions"
  | "setAgentConfigOverrides"
  | "setAuthRequiredBanner"
  | "setExternalAgents"
>

export function useExternalAgents({
  currentThreadRef,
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
  const pendingDiscoveryRef = useRef(new Map<string, Promise<AgentSlashCommand[]>>())
  const attemptedDiscoveryRef = useRef(new Set<string>())

  const discoverAgentCommands = useCallback(
    async (agentId: string, opts?: { workspacePath?: string | null; force?: boolean }) => {
      const workspacePath = opts?.workspacePath || currentThreadRef.current?.workspacePath || undefined
      const key = `${agentId}::${workspacePath ?? ""}`
      if (!opts?.force && attemptedDiscoveryRef.current.has(key)) return []
      const existing = pendingDiscoveryRef.current.get(key)
      if (existing) return existing

      attemptedDiscoveryRef.current.add(key)
      const request = fetch(`/api/agents/${encodeURIComponent(agentId)}/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "commands",
          threadId: currentThreadRef.current?.id,
          workspacePath,
          force: Boolean(opts?.force),
        }),
      })
        .then(async (res) => {
          if (!res.ok) throw new Error("Command discovery failed")
          const data = (await res.json()) as { commands?: AgentSlashCommand[] }
          const commands = Array.isArray(data.commands) ? data.commands : []
          if (commands.length > 0 || opts?.force) {
            setExternalAgents((prev) =>
              prev.map((agent) =>
                agent.id === agentId && agent.enabled
                  ? { ...agent, advertisedSlashCommands: commands }
                  : agent
              )
            )
          }
          return commands
        })
        .catch(() => [])
        .finally(() => {
          pendingDiscoveryRef.current.delete(key)
        })

      pendingDiscoveryRef.current.set(key, request)
      return request
    },
    [currentThreadRef, setExternalAgents]
  )

  return { refreshExternalAgents, discoverAgentCommands }
}
