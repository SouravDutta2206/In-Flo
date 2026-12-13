import { useState, useEffect } from "react"
import { useChat } from "@/features/chat/use-chat"
import { getThreadPanelKey, useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import {
  useThreadDetailsStore,
  type ThreadDetailsPresentation,
} from "@/features/threads/details/thread-details-store"

export const INLINE_MIN_VIEWPORT_WIDTH = 1160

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
    const onResize = () => {
      setWideViewport(window.innerWidth >= INLINE_MIN_VIEWPORT_WIDTH)
    }
    onResize()
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [])

  // Mirrors T3 Code: inline when right panel is closed & canvas has room; popover when a side tab opens
  const mode: ThreadDetailsPresentation = !rightPanelOpen && wideViewport ? "inline" : "popover"

  useEffect(() => {
    if (mode === "inline" && popoverOpen) {
      setPopoverOpen(false)
    }
  }, [mode, popoverOpen, setPopoverOpen])

  const isOpen = mode === "inline" ? inlineOpen : popoverOpen
  const inlineVisible = enabled && mode === "inline" && inlineOpen

  return { mode, isOpen, inlineVisible, enabled }
}
