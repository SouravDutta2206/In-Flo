import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import type { CacheRetention } from "@/shared/contracts/agents/configuration"
import type { ApprovalPolicy } from "@/shared/contracts/agents/permissions"
import type { ToolGroup } from "@/shared/contracts/settings"
import type { ThinkingLevel } from "@/shared/contracts/models"
import type { ExtendedSettings } from "@/features/chat/chat-contract"

type PreferencesOptions = Pick<ChatState, "setSettings" | "setApprovalPolicyState" | "setEnabledToolGroups">

export function usePreferences({
  setSettings,
  setApprovalPolicyState,
  setEnabledToolGroups,
}: PreferencesOptions) {
  const updatePreferences = useCallback(
    async (patch: {
      activeModel?: string
      activeProvider?: string
      thinkingLevel?: ThinkingLevel
      geminiFreeTier?: boolean
      nvidiaRateLimit?: boolean
      defaultWorkspace?: string
      approvalPolicy?: ApprovalPolicy
      enabledToolGroups?: ToolGroup[]
      cacheRetention?: CacheRetention
      idleCompactionEnabled?: boolean
      ollamaBaseUrl?: string
      ollamaNumCtx?: number
    }) => {
      try {
        const res = await fetch("/api/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        })
        if (!res.ok) return false
        const data = (await res.json()) as ExtendedSettings
        setSettings(data)
        if (data.approvalPolicy) setApprovalPolicyState(data.approvalPolicy)
        if (Array.isArray(data.enabledToolGroups)) setEnabledToolGroups(data.enabledToolGroups)
        return true
      } catch (err) {
        console.error("Failed to update preferences:", err)
        return false
      }
    },
    [setApprovalPolicyState, setEnabledToolGroups, setSettings]
  )

  const toggleToolGroup = useCallback(
    (group: ToolGroup) => {
      setEnabledToolGroups((prev) => {
        const next = prev.includes(group) ? prev.filter((g) => g !== group) : [...prev, group]
        void updatePreferences({ enabledToolGroups: next })
        return next
      })
    },
    [setEnabledToolGroups, updatePreferences]
  )

  const setApprovalPolicy = useCallback(
    (policy: ApprovalPolicy) => {
      setApprovalPolicyState(policy)
      void updatePreferences({ approvalPolicy: policy })
    },
    [setApprovalPolicyState, updatePreferences]
  )
  return { updatePreferences, toggleToolGroup, setApprovalPolicy }
}
