"use client"

import { useState } from "react"
import { Code2, ExternalLink, Maximize2, Minimize2 } from "lucide-react"
import { useChat } from "@/context/chat-context"
import { getThreadPanelKey, useRightPanelStore } from "@/lib/right-panel-store"

interface HtmlRenderFrameProps {
  id: string
  title: string
  html: string
  height?: number
}

export function HtmlRenderFrame({ id, title, html, height = 360 }: HtmlRenderFrameProps) {
  const { activeSpace, currentThread } = useChat()
  const threadKey = getThreadPanelKey(currentThread?.id, activeSpace)
  const openSurface = useRightPanelStore((s) => s.openSurface)
  const [expanded, setExpanded] = useState(false)

  const frameHeight = expanded ? Math.max(height + 200, 560) : height

  return (
    <div className="my-2.5 rounded-xl border border-border bg-card overflow-hidden shadow-xs">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-border/80 bg-muted/30">
        <div className="flex items-center gap-1.5 min-w-0">
          <Code2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          <span className="text-xs font-medium text-foreground truncate">{title}</span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? "Compact height" : "Expand height"}
            className="h-6 w-6 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            {expanded ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
          </button>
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
            title="Open in Right Panel tab"
            className="inline-flex items-center gap-1 h-6 px-2 rounded text-2xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <ExternalLink className="h-3 w-3" />
            <span>Open in Tab</span>
          </button>
        </div>
      </div>

      <iframe
        title={title}
        sandbox="allow-scripts"
        srcDoc={html}
        style={{ height: `${frameHeight}px` }}
        className="w-full border-0 bg-white block"
      />
    </div>
  )
}
