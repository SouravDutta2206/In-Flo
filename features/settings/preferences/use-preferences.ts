import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback, useRef } from "react"
import { toast } from "sonner"
import type { CacheRetention, ApprovalPolicy } from "@/shared/contracts/agents/configuration"
import type { AttachmentReadMode, ToolGroup } from "@/shared/contracts/settings"
import type { ThinkingLevel } from "@/shared/contracts/models"
import type { ExtendedSettings } from "@/features/chat/chat-contract"

type PreferencesOptions = Pick<
  ChatState,
  "settings" | "enabledToolGroups" | "setSettings" | "setApprovalPolicyState" | "setEnabledToolGroups"
>

export function usePreferences({
  settings,
  enabledToolGroups,
  setSettings,
  setApprovalPolicyState,
  setEnabledToolGroups,
}: PreferencesOptions) {
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const enabledToolGroupsRef = useRef(enabledToolGroups)
  enabledToolGroupsRef.current = enabledToolGroups
  const queueRef = useRef<Promise<unknown>>(Promise.resolve())

  const updatePreferences = useCallback(
    (patch: {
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
      attachmentReadMode?: AttachmentReadMode
      ollamaBaseUrl?: string
      ollamaNumCtx?: number
    }): Promise<boolean> => {
      const run = queueRef.current.then(async () => {
        try {
          const res = await fetch("/api/settings", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(patch),
          })
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const data = (await res.json()) as ExtendedSettings
          settingsRef.current = data
          setSettings(data)
          if (data.approvalPolicy) setApprovalPolicyState(data.approvalPolicy)
          if (Array.isArray(data.enabledToolGroups)) {
            enabledToolGroupsRef.current = data.enabledToolGroups
            setEnabledToolGroups(data.enabledToolGroups)
          }
          return true
        } catch (err) {
          console.error("Failed to update preferences:", err)
          const saved = settingsRef.current
          if (saved.approvalPolicy) setApprovalPolicyState(saved.approvalPolicy)
          if (Array.isArray(saved.enabledToolGroups)) {
            enabledToolGroupsRef.current = saved.enabledToolGroups
            setEnabledToolGroups(saved.enabledToolGroups)
          }
          toast.error("Failed to save preference changes")
          return false
        }
      })
      queueRef.current = run.catch(() => false)
      return run
    },
    [setApprovalPolicyState, setEnabledToolGroups, setSettings]
  )

  const toggleToolGroup = useCallback(
    (group: ToolGroup) => {
      const prev = enabledToolGroupsRef.current
      const next = prev.includes(group) ? prev.filter((g) => g !== group) : [...prev, group]
      enabledToolGroupsRef.current = next
      setEnabledToolGroups(next)
      void updatePreferences({ enabledToolGroups: next })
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
