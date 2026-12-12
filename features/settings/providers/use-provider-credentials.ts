import type { ProviderConfigClient } from "@/shared/contracts/settings"
import { toast } from "sonner"

interface ProviderCredentialsOptions {
  refreshExternalAgents: (probePassive?: boolean) => Promise<void>
  keyDrafts: Record<string, string>
  setSavingId: React.Dispatch<React.SetStateAction<string | null>>
  setKeyDrafts: React.Dispatch<React.SetStateAction<Record<string, string>>>
  refreshSettings: () => Promise<void>
  modelDrafts: Record<string, string>
  getProviderInfo: (id: string) => ProviderConfigClient
  setModelDrafts: React.Dispatch<React.SetStateAction<Record<string, string>>>
}

export function useProviderCredentials({
  refreshExternalAgents,
  keyDrafts,
  setSavingId,
  setKeyDrafts,
  refreshSettings,
  modelDrafts,
  getProviderInfo,
  setModelDrafts,
}: ProviderCredentialsOptions) {
  const handleSaveKey = async (providerId: string) => {
    const draft = (keyDrafts[providerId] || "").trim()
    if (!draft) {
      toast.error("Enter an API key first")
      return
    }
    setSavingId(providerId)
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerUpdate: { provider: providerId, apiKey: draft },
        }),
      })
      if (!res.ok) throw new Error("Failed to save key")
      setKeyDrafts((prev) => ({ ...prev, [providerId]: "" }))
      await Promise.all([refreshSettings(), refreshExternalAgents(false)])
      toast.success(`Saved ${providerId} API key`)
    } catch {
      toast.error("Failed to save API key")
    } finally {
      setSavingId(null)
    }
  }

  const handleClearKey = async (providerId: string) => {
    setSavingId(providerId)
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerUpdate: { provider: providerId, clearKey: true },
        }),
      })
      if (!res.ok) throw new Error("Failed to clear key")
      await Promise.all([refreshSettings(), refreshExternalAgents(false)])
      toast.success(`Cleared ${providerId} API key`)
    } catch {
      toast.error("Failed to clear API key")
    } finally {
      setSavingId(null)
    }
  }

  const handleAddCustomModel = async (providerId: string) => {
    const modelName = (modelDrafts[providerId] || "").trim()
    if (!modelName) return
    const current = getProviderInfo(providerId).models
    if (current.includes(modelName)) {
      toast.error("Model already added")
      return
    }
    const nextModels = [...current, modelName]
    const res = await fetch("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providerUpdate: { provider: providerId, models: nextModels },
      }),
    })
    if (res.ok) {
      setModelDrafts((prev) => ({ ...prev, [providerId]: "" }))
      await refreshSettings()
      toast.success(`Added ${modelName}`)
    }
  }

  const handleRemoveCustomModel = async (providerId: string, modelName: string) => {
    const current = getProviderInfo(providerId).models
    const nextModels = current.filter((m) => m !== modelName)
    const res = await fetch("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providerUpdate: { provider: providerId, models: nextModels },
      }),
    })
    if (res.ok) {
      await refreshSettings()
      toast.success(`Removed ${modelName}`)
    }
  }
  return { handleSaveKey, handleAddCustomModel, handleRemoveCustomModel, handleClearKey }
}
