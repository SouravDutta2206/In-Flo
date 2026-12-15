"use client"

import { useEffect, useMemo, useState } from "react"
import { ExternalLink } from "lucide-react"
import { useChat } from "@/features/chat/use-chat"
import { buildThemedHtmlSrcDoc } from "@/shared/rendering/html-render-document"
import { getThreadPanelKey, useRightPanelStore } from "@/features/workspace/panel/right-panel-store"

interface HtmlRenderFrameProps {
  id: string
  title: string
  html: string
  height?: number
}

const MIN_FRAME_HEIGHT = 80
const MAX_FRAME_HEIGHT = 2000

export function HtmlRenderFrame({ id, title, html, height = 360 }: HtmlRenderFrameProps) {
  const { activeSpace, currentThreadId } = useChat((state) => ({
    activeSpace: state.activeSpace,
    currentThreadId: state.currentThread?.id,
  }))
  const threadKey = getThreadPanelKey(currentThreadId, activeSpace)
  const openSurface = useRightPanelStore((s) => s.openSurface)

  const initialHeight = Math.min(Math.max(Math.round(height || 360), MIN_FRAME_HEIGHT), MAX_FRAME_HEIGHT)
  const [measuredHeight, setMeasuredHeight] = useState<number>(initialHeight)
  const [overflowsMax, setOverflowsMax] = useState(false)

  useEffect(() => {
    setMeasuredHeight(initialHeight)
    setOverflowsMax(false)
  }, [id, initialHeight])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data
      if (
        !data ||
        typeof data !== "object" ||
        data.type !== "inflo:html-render-height" ||
        data.frameId !== id ||
        typeof data.height !== "number"
      ) {
        return
      }
      const next = Math.min(Math.max(Math.ceil(data.height), MIN_FRAME_HEIGHT), MAX_FRAME_HEIGHT)
      setMeasuredHeight(next)
      setOverflowsMax(data.height > MAX_FRAME_HEIGHT)
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [id])

  const srcDoc = useMemo(
    () =>
      buildThemedHtmlSrcDoc(html, {
        frameId: id,
        autoHeight: true,
        gutterPx: 8,
      }),
    [html, id]
  )

  return (
    <div className="group relative -mx-2 my-1 w-[calc(100%+16px)]">
      <div className="pointer-events-none absolute right-2 top-2 z-10 flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100">
        <button
          type="button"
          onClick={() =>
            openSurface(threadKey, {
              id: `html-preview:${id}`,
              kind: "html-preview",
              title,
              html,
            })
          }
          title={`Open "${title}" in Right Panel`}
          className="pointer-events-auto inline-flex items-center gap-1 h-6 px-2 rounded-md border border-[#363636] bg-popover text-2xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
        >
          <ExternalLink className="h-3 w-3" />
          <span>Open in Tab</span>
        </button>
      </div>

      <iframe
        title={title}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        scrolling={overflowsMax ? "auto" : "no"}
        style={{ height: `${measuredHeight}px` }}
        className="w-full border-0 bg-transparent block overflow-hidden"
      />
    </div>
  )
}
