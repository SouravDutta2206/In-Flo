"use client"

import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react"
import { useTheme } from "next-themes"
import { Check, Code2, Copy, Download, Maximize2, Minus, Plus, RotateCcw } from "lucide-react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { cn } from "@/lib/utils"

interface MermaidDiagramProps {
  code: string
  title?: string
  compact?: boolean
  className?: string
  showSourceToggle?: boolean
}

type RenderResult = { code: string; theme: string; svg?: string; error?: string }

let renderQueue = Promise.resolve()
let renderId = 0
const origin = { x: 0, y: 0 }

function ToolButton({
  label,
  children,
  onClick,
  disabled,
  pressed,
}: {
  label: string
  children: ReactNode
  onClick: () => void
  disabled?: boolean
  pressed?: boolean
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40 aria-pressed:bg-accent aria-pressed:text-foreground"
    >
      {children}
    </button>
  )
}

export function MermaidDiagram({
  code,
  title = "Mermaid diagram",
  compact = false,
  className,
  showSourceToggle = true,
}: MermaidDiagramProps) {
  const { resolvedTheme } = useTheme()
  const theme = resolvedTheme === "dark" ? "dark" : "default"
  const [result, setResult] = useState<RenderResult>()
  const [zoom, setZoom] = useState(1)
  const [position, setPosition] = useState(origin)
  const [showSource, setShowSource] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [copyStatus, setCopyStatus] = useState("")
  const drag = useRef<{ x: number; y: number; pointerId: number } | null>(null)
  const current = result?.code === code && result.theme === theme ? result : undefined
  const svgUrl = current?.svg
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(current.svg)}`
    : undefined

  useEffect(() => {
    if (!code.trim()) return
    let active = true

    // Mermaid's configuration is shared across all mounted diagrams.
    renderQueue = renderQueue.then(async () => {
      if (!active) return
      try {
        const { default: mermaid } = await import("mermaid")
        if (!active) return
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          suppressErrorRendering: true,
          theme,
          htmlLabels: false,
        })
        const { svg } = await mermaid.render(`inflo-mermaid-${++renderId}`, code)
        if (active) setResult({ code, theme, svg })
      } catch (error) {
        if (active) {
          setResult({
            code,
            theme,
            error: error instanceof Error ? error.message : "Check the Mermaid syntax and try again.",
          })
        }
      }
    })
    return () => {
      active = false
    }
  }, [code, theme])

  useEffect(() => {
    setZoom(1)
    setPosition(origin)
    setCopyStatus("")
  }, [code])

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (!svgUrl || event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = {
      x: event.clientX - position.x,
      y: event.clientY - position.y,
      pointerId: event.pointerId,
    }
  }

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.pointerId !== event.pointerId) return
    setPosition({ x: event.clientX - drag.current.x, y: event.clientY - drag.current.y })
  }

  function resetView() {
    setZoom(1)
    setPosition(origin)
  }

  async function copySource() {
    try {
      await navigator.clipboard.writeText(code)
      setCopyStatus("Copied source")
    } catch {
      setCopyStatus("Could not copy source")
    }
  }

  function downloadSvg() {
    if (!svgUrl) return
    const link = document.createElement("a")
    link.href = svgUrl
    link.download = `${title.replace(/\.(?:mmd|mermaid)$/i, "")}.svg`
    link.click()
  }

  function renderToolbar(inDialog = false) {
    const diagramVisible = Boolean(svgUrl) && (!showSource || inDialog)
    return (
      <div
        className={cn(
          "flex shrink-0 flex-wrap items-center gap-0.5",
          !inDialog && "border-b border-border/60 px-2 py-1"
        )}
      >
        {!compact && !inDialog && <span className="mr-auto truncate px-1 text-xs font-medium">{title}</span>}
        <ToolButton
          label="Zoom out"
          disabled={!diagramVisible || zoom <= 0.25}
          onClick={() => setZoom((value) => Math.max(0.25, value / 1.25))}
        >
          <Minus className="h-3.5 w-3.5" />
        </ToolButton>
        <span className="min-w-10 text-center font-mono text-xs tabular-nums text-muted-foreground">
          {Math.round(zoom * 100)}%
        </span>
        <ToolButton
          label="Zoom in"
          disabled={!diagramVisible || zoom >= 4}
          onClick={() => setZoom((value) => Math.min(4, value * 1.25))}
        >
          <Plus className="h-3.5 w-3.5" />
        </ToolButton>
        <ToolButton label="Reset view" disabled={!diagramVisible} onClick={resetView}>
          <RotateCcw className="h-3.5 w-3.5" />
        </ToolButton>
        {!inDialog && (
          <ToolButton label="Fullscreen" disabled={!svgUrl} onClick={() => setFullscreen(true)}>
            <Maximize2 className="h-3.5 w-3.5" />
          </ToolButton>
        )}
        {showSourceToggle && !inDialog && (
          <ToolButton
            label="Show source"
            pressed={showSource}
            onClick={() => setShowSource((value) => !value)}
          >
            <Code2 className="h-3.5 w-3.5" />
          </ToolButton>
        )}
        <ToolButton
          label={copyStatus === "Copied source" ? "Copied source" : "Copy source"}
          onClick={() => void copySource()}
        >
          {copyStatus === "Copied source" ? (
            <Check className="h-3.5 w-3.5 text-primary" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </ToolButton>
        <ToolButton label="Download SVG" disabled={!svgUrl} onClick={downloadSvg}>
          <Download className="h-3.5 w-3.5" />
        </ToolButton>
        <span role="status" className="sr-only">
          {copyStatus}
        </span>
      </div>
    )
  }

  function renderCanvas(inDialog = false) {
    if (!inDialog && showSource) {
      return (
        <pre className="inflo-code-view min-h-0 flex-1 overflow-auto">
          <code>{code}</code>
        </pre>
      )
    }
    if (!svgUrl) {
      return (
        <div className="flex min-h-28 flex-1 flex-col items-center justify-center gap-2 overflow-auto p-4 text-xs text-muted-foreground">
          {!code.trim() ? (
            <p>No Mermaid source</p>
          ) : current?.error ? (
            <div role="alert" className="max-w-full">
              <p className="font-medium text-destructive">Unable to render Mermaid diagram</p>
              <pre className="mt-2 whitespace-pre-wrap break-words">{current.error}</pre>
            </div>
          ) : (
            <p role="status">Rendering diagram…</p>
          )}
        </div>
      )
    }
    return (
      <div
        className={cn(
          "relative grid min-h-0 flex-1 touch-none cursor-grab select-none place-items-center overflow-hidden p-4 active:cursor-grabbing",
          compact && !inDialog && "h-[min(45vh,22rem)] flex-none"
        )}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onLostPointerCapture={() => {
          drag.current = null
        }}
      >
        {/* Image mode keeps the SVG out of the document's interactive DOM. */}
        <img
          src={svgUrl}
          alt={title}
          draggable={false}
          className="pointer-events-none absolute max-h-[calc(100%-2rem)] max-w-[calc(100%-2rem)]"
          style={{ transform: `translate(${position.x}px, ${position.y}px) scale(${zoom})` }}
        />
      </div>
    )
  }

  return (
    <div
      className={cn(
        "flex min-h-0 min-w-0 flex-col overflow-hidden bg-background",
        compact ? "my-2 rounded-lg border border-border/70" : "flex-1",
        className
      )}
    >
      {renderToolbar()}
      {renderCanvas()}
      <Dialog open={fullscreen} onOpenChange={setFullscreen}>
        <DialogContent
          aria-describedby={undefined}
          className="flex h-[95vh] w-[96vw] max-w-none flex-col gap-1 p-3"
        >
          <DialogTitle className="truncate pr-9 text-sm">{title}</DialogTitle>
          {renderToolbar(true)}
          {renderCanvas(true)}
        </DialogContent>
      </Dialog>
    </div>
  )
}

export default MermaidDiagram
