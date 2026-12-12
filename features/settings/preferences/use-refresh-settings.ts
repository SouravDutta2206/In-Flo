import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import type { ExtendedSettings } from "@/features/chat/chat-contract"

type RefreshSettingsOptions = Pick<
  ChatState,
  "setSettings" | "setApprovalPolicyState" | "setEnabledToolGroups"
>

export function useRefreshSettings({
  setSettings,
  setApprovalPolicyState,
  setEnabledToolGroups,
}: RefreshSettingsOptions) {
  const refreshSettings = useCallback(async () => {
    try {
      const res = await fetch("/api/settings")
      if (!res.ok) return
      const data = (await res.json()) as ExtendedSettings
      setSettings(data)
      if (data.approvalPolicy) setApprovalPolicyState(data.approvalPolicy)
      if (Array.isArray(data.enabledToolGroups)) setEnabledToolGroups(data.enabledToolGroups)
    } catch (err) {
      console.error("Failed to load settings:", err)
    }
  }, [setApprovalPolicyState, setEnabledToolGroups, setSettings])
  return { refreshSettings }
}
