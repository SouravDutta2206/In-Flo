import type { ExtendedSettings } from "@/features/chat/chat-contract"
import React, { useCallback } from "react"
import type { AcpConfigOption, ExternalAgentConfig } from "@/shared/contracts/agents/configuration"
import type { Model, ThinkingLevel } from "@/shared/contracts/models"
import {
  findAcpModelOption,
  findAcpThoughtOption,
} from "@/features/chat/composer/model-selector/selection/thinking-level"

interface ModelSelectionOptions {
  settings: ExtendedSettings
  selectedAgentId: string
  enabledExternalAgents: ExternalAgentConfig[]
  getAgentConfigOptions: (agent: ExternalAgentConfig) => AcpConfigOption[]
  isExternalSelected: boolean
  selectedModelId: string
  activeExternalThoughtOpt: AcpConfigOption | null
  setOpen: React.Dispatch<React.SetStateAction<boolean>>
  setSelectedAgentId: (agentId: string, initialOverrides?: Record<string, string>) => void
  refreshExternalAgents: (probePassive?: boolean) => Promise<void>
  updatePreferences: import("@/features/chat/chat-contract").ChatContextType["updatePreferences"]
  setAgentConfigOverride: (configId: string, value: string) => void
}

export function useModelSelection({
  settings,
  selectedAgentId,
  enabledExternalAgents,
  getAgentConfigOptions,
  isExternalSelected,
  selectedModelId,
  activeExternalThoughtOpt,
  setOpen,
  setSelectedAgentId,
  refreshExternalAgents,
  updatePreferences,
  setAgentConfigOverride,
}: ModelSelectionOptions) {
  const isRowSelected = useCallback(
    (model: Model): boolean => {
      if (model.provider.startsWith("acp:")) {
        return isExternalSelected && selectedAgentId === model.provider && selectedModelId === model.model_id
      }
      return (
        !isExternalSelected &&
        selectedModelId === model.model_id &&
        (!settings.activeProvider || settings.activeProvider === model.provider)
      )
    },
    [isExternalSelected, selectedAgentId, selectedModelId, settings.activeProvider]
  )

  const handleSelectModel = useCallback(
    (model: Model) => {
      if (model.provider.startsWith("acp:")) {
        const targetAgent = enabledExternalAgents.find((a) => a.id === model.provider)
        const targetOpts = targetAgent ? getAgentConfigOptions(targetAgent) : []
        const targetModelOpt = findAcpModelOption(targetOpts)
        const targetThoughtOpt = findAcpThoughtOption(targetOpts)
        const modelConfigKey = targetModelOpt?.id || "model"
        const wasAlreadySelected =
          isExternalSelected && selectedAgentId === model.provider && selectedModelId === model.model_id

        setSelectedAgentId(
          model.provider,
          model.model_id !== "default" ? { [modelConfigKey]: model.model_id } : undefined
        )

        if (model.model_id !== "default") {
          void fetch(`/api/agents/${encodeURIComponent(model.provider)}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ defaultModel: model.model_id }),
          })
            .then((res) => {
              if (res.ok) void refreshExternalAgents(false)
            })
            .catch(() => {})
        }

        const hasEffort = Boolean(targetThoughtOpt && targetThoughtOpt.options.length > 0)
        if (!hasEffort || wasAlreadySelected) {
          setOpen(false)
        }
        return
      }

      // Built-in API / Ollama model
      if (selectedAgentId !== "builtin") {
        setSelectedAgentId("builtin")
      }

      const levels =
        model.reasoning && model.thinkingLevels && model.thinkingLevels.length > 0
          ? model.thinkingLevels
          : (["off"] as ThinkingLevel[])
      const modelHasReasoning = Boolean(model.reasoning && levels.some((l) => l !== "off"))
      const wasAlreadySelected =
        !isExternalSelected &&
        model.model_id === settings.activeModel &&
        model.provider === settings.activeProvider

      let nextThinking = settings.thinkingLevel || "medium"
      if (!model.reasoning) {
        nextThinking = "off"
      } else if (!levels.includes(nextThinking)) {
        nextThinking = levels.includes("medium") ? "medium" : levels.includes("high") ? "high" : levels[0]
      }

      void updatePreferences({
        activeModel: model.model_id,
        activeProvider: model.provider,
        thinkingLevel: nextThinking,
      })

      if (!modelHasReasoning || wasAlreadySelected) {
        setOpen(false)
      }
    },
    [
      enabledExternalAgents,
      getAgentConfigOptions,
      isExternalSelected,
      refreshExternalAgents,
      selectedAgentId,
      selectedModelId,
      setOpen,
      setSelectedAgentId,
      settings.activeModel,
      settings.activeProvider,
      settings.thinkingLevel,
      updatePreferences,
    ]
  )

  const handleSelectEffortValue = useCallback(
    (value: string) => {
      if (isExternalSelected && activeExternalThoughtOpt) {
        setAgentConfigOverride(activeExternalThoughtOpt.id, value)
        return
      }
      void updatePreferences({ thinkingLevel: value as ThinkingLevel })
    },
    [activeExternalThoughtOpt, isExternalSelected, setAgentConfigOverride, updatePreferences]
  )
  return { handleSelectModel, isRowSelected, handleSelectEffortValue }
}
