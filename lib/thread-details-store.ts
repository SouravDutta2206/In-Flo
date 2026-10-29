"use client"

import { create } from "zustand"
import { persist, createJSONStorage } from "zustand/middleware"

export type ThreadDetailsPresentation = "inline" | "popover"

interface ThreadDetailsStore {
  /** Persistent toggle for the floating inline Details card (default ON in Code space). */
  inlineOpen: boolean
  /** Ephemeral toggle for the popover Details card when a side tab is open or canvas is narrow. */
  popoverOpen: boolean
  setInlineOpen: (open: boolean) => void
  setPopoverOpen: (open: boolean) => void
  toggleForMode: (mode: ThreadDetailsPresentation) => void
}

export const useThreadDetailsStore = create<ThreadDetailsStore>()(
  persist(
    (set) => ({
      inlineOpen: true,
      popoverOpen: false,

      setInlineOpen: (open) => set({ inlineOpen: open }),
      setPopoverOpen: (open) => set({ popoverOpen: open }),

      toggleForMode: (mode) =>
        set((state) =>
          mode === "inline"
            ? { inlineOpen: !state.inlineOpen }
            : { popoverOpen: !state.popoverOpen }
        ),
    }),
    {
      name: "inflo:thread-details:v2",
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        inlineOpen: state.inlineOpen,
      }),
    }
  )
)
