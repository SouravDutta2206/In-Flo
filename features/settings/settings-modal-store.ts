import { create } from "zustand"

export type SettingsTabId = "providers" | "ollama" | "workspace"

interface SettingsModalState {
  open: boolean
  activeTab: SettingsTabId
  focusAgentId: string | null
  openSettings: (tab?: SettingsTabId, focusAgentId?: string | null) => void
  setActiveTab: (tab: SettingsTabId) => void
  closeSettings: () => void
}

export const useSettingsModalStore = create<SettingsModalState>((set) => ({
  open: false,
  activeTab: "providers",
  focusAgentId: null,
  openSettings: (tab, focusAgentId = null) =>
    set((state) => ({
      open: true,
      activeTab: tab ?? state.activeTab,
      focusAgentId: focusAgentId ?? null,
    })),
  setActiveTab: (tab) => set({ activeTab: tab }),
  closeSettings: () => set({ open: false, focusAgentId: null }),
}))
