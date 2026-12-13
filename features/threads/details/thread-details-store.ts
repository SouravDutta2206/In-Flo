"use client"

import { useEffect, useState } from "react"
import { create } from "zustand"
import { persist, createJSONStorage } from "zustand/middleware"
import { useChat } from "@/features/chat/use-chat"
import { getThreadPanelKey, useRightPanelStore } from "@/features/workspace/panel/right-panel-store"

export type ThreadDetailsPresentation = "inline" | "popover"
export const INLINE_MIN_VIEWPORT_WIDTH = 1160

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
          mode === "inline" ? { inlineOpen: !state.inlineOpen } : { popoverOpen: !state.popoverOpen }
        ),
    }),
    {
      name: "inflo:thread-details:v2",
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({ inlineOpen: state.inlineOpen }),
    }
  )
)

/** Shared hook determining whether Details floats inline on the canvas or anchors as a popover. */
export function useThreadDetailsPresentation(): {
  mode: ThreadDetailsPresentation
  isOpen: boolean
  inlineVisible: boolean
  enabled: boolean
} {
  const { activeSpace, currentThreadId, isEphemeral } = useChat((state) => ({
    activeSpace: state.activeSpace,
    currentThreadId: state.currentThread?.id,
    isEphemeral: Boolean(state.currentThread?.ephemeral),
  }))
  const enabled = activeSpace === "code" || isEphemeral
  const threadKey = getThreadPanelKey(currentThreadId, activeSpace)
  const rightPanelOpen = useRightPanelStore((s) => {
    const p = s.byThread[threadKey]
    return Boolean(p && p.open && p.surfaces.length > 0)
  })
  const inlineOpen = useThreadDetailsStore((s) => s.inlineOpen)
  const popoverOpen = useThreadDetailsStore((s) => s.popoverOpen)
  const setPopoverOpen = useThreadDetailsStore((s) => s.setPopoverOpen)

  const [wideViewport, setWideViewport] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= INLINE_MIN_VIEWPORT_WIDTH : true
  )

  useEffect(() => {
    const mql = window.matchMedia(`(min-width: ${INLINE_MIN_VIEWPORT_WIDTH}px)`)
    const sync = () => setWideViewport(mql.matches)
    sync()
    mql.addEventListener("change", sync)
    return () => mql.removeEventListener("change", sync)
  }, [])

  const mode: ThreadDetailsPresentation = !rightPanelOpen && wideViewport ? "inline" : "popover"

  useEffect(() => {
    if (mode === "inline" && popoverOpen) setPopoverOpen(false)
  }, [mode, popoverOpen, setPopoverOpen])

  return {
    mode,
    isOpen: mode === "inline" ? inlineOpen : popoverOpen,
    inlineVisible: enabled && mode === "inline" && inlineOpen,
    enabled,
  }
}
