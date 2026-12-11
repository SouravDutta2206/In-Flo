"use client"

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { createPortal } from "react-dom"
import { Quote } from "lucide-react"
import { Button } from "@/components/ui/button"
import { revealedQuoteRanges } from "@/components/messages/assistant-quote-navigation"
import { MAX_ASSISTANT_QUOTE_LENGTH, type AssistantQuote } from "@/lib/composer-citation"
import { ASSISTANT_QUOTE_SOURCE, captureAssistantQuote } from "@/lib/assistant-quote-range"

const ACTION_GAP = 6

interface SelectedQuote {
  quote: AssistantQuote
  sourceLeft: number
  rect: DOMRect
  bounds: DOMRect
}

function readSelectedQuote(viewport: HTMLElement, threadId: string): SelectedQuote | null {
  const selection = viewport.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null

  const range = selection.getRangeAt(0)
  if (revealedQuoteRanges.has(range)) return null
  const common = range.commonAncestorContainer
  const element = common instanceof Element ? common : common.parentElement
  const source = element?.closest<HTMLElement>(ASSISTANT_QUOTE_SOURCE)
  if (!source || !viewport.contains(source)) return null

  const bounds = viewport.getBoundingClientRect()
  const rect = range.getBoundingClientRect()
  if (
    rect.width === 0 ||
    rect.height === 0 ||
    rect.right <= bounds.left ||
    rect.left >= bounds.right ||
    rect.bottom <= bounds.top ||
    rect.top >= bounds.bottom
  ) return null

  const quote = captureAssistantQuote(source, range, threadId)
  return quote ? { quote, rect, bounds, sourceLeft: source.getBoundingClientRect().left } : null
}

export function AssistantSelectionAction({
  viewportRef,
  onCite,
  threadId,
}: {
  viewportRef: RefObject<HTMLElement | null>
  onCite: (quote: AssistantQuote) => boolean
  threadId: string
}) {
  const [selected, setSelected] = useState<SelectedQuote | null>(null)
  const actionRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const viewport = viewportRef.current
    const doc = viewport?.ownerDocument
    const view = doc?.defaultView
    if (!viewport || !doc || !view) return

    const listeners = new AbortController()
    const options = { signal: listeners.signal }
    let selecting = false

    const dismiss = () => setSelected(null)
    const update = (event?: Event) => {
      if (selecting || (event?.type === "selectionchange" && doc.activeElement === actionRef.current)) return
      setSelected(readSelectedQuote(viewport, threadId))
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!event.isPrimary || actionRef.current?.contains(event.target as Node)) return
      selecting = event.button === 0 && viewport.contains(event.target as Node)
      dismiss()
    }
    const onPointerUp = (event: PointerEvent) => {
      if (!event.isPrimary || !selecting) return
      selecting = false
      update()
    }
    const cancel = () => {
      selecting = false
      dismiss()
    }
    const onLayoutChange = () => {
      if (actionRef.current) update()
    }
    const onFocusIn = (event: FocusEvent) => {
      if (actionRef.current && event.target !== actionRef.current) dismiss()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const action = actionRef.current
      if (!action || event.defaultPrevented || event.isComposing) return
      if (event.key === "Escape") {
        event.preventDefault()
        dismiss()
      }
      if (
        event.key === "Tab" &&
        !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey &&
        !action.disabled && event.target !== action
      ) {
        event.preventDefault()
        action.focus({ preventScroll: true })
      }
    }

    doc.addEventListener("selectionchange", update, options)
    doc.addEventListener("pointerdown", onPointerDown, { ...options, capture: true })
    doc.addEventListener("focusin", onFocusIn, options)
    doc.addEventListener("keydown", onKeyDown, options)
    viewport.addEventListener("contextmenu", dismiss, options)
    viewport.addEventListener("scroll", onLayoutChange, { ...options, capture: true })
    view.addEventListener("pointerup", onPointerUp, options)
    view.addEventListener("pointercancel", cancel, options)
    view.addEventListener("blur", cancel, options)
    view.addEventListener("resize", onLayoutChange, options)
    const resizeObserver = new ResizeObserver(onLayoutChange)
    resizeObserver.observe(viewport)

    return () => {
      resizeObserver.disconnect()
      listeners.abort()
    }
  }, [viewportRef, threadId])

  useLayoutEffect(() => {
    const action = actionRef.current
    const view = action?.ownerDocument.defaultView
    if (!action || !view || !selected) return

    const { bounds, rect, sourceLeft } = selected
    const left = Math.max(bounds.left, 0) + ACTION_GAP
    const right = Math.min(bounds.right, view.innerWidth) - ACTION_GAP - action.offsetWidth
    const top = Math.max(bounds.top, 0) + ACTION_GAP
    const bottom = Math.min(bounds.bottom, view.innerHeight) - ACTION_GAP - action.offsetHeight
    const above = rect.top - ACTION_GAP - action.offsetHeight
    const below = rect.bottom + ACTION_GAP
    action.style.left = `${Math.max(left, Math.min(sourceLeft, right))}px`
    action.style.top = `${above >= top ? above : below <= bottom ? below : top}px`
  }, [selected])

  if (!selected) return null
  const tooLong = selected.quote.text.length > MAX_ASSISTANT_QUOTE_LENGTH
  return createPortal(
    <Button
      ref={actionRef}
      type="button"
      size="sm"
      variant="outline"
      className="fixed z-40 h-8 select-none gap-1.5 bg-popover px-2.5 text-xs text-popover-foreground shadow-md"
      tabIndex={-1}
      disabled={tooLong}
      aria-label={tooLong ? "Selection is too long to cite" : "Cite selection in composer"}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        const selection = actionRef.current?.ownerDocument.getSelection()
        const anchor = selection?.anchorNode
        if (!onCite(selected.quote)) return
        if (selection?.anchorNode === anchor) selection?.removeAllRanges()
        setSelected(null)
      }}
    >
      <Quote aria-hidden="true" />
      {tooLong ? "Shorten selection" : "Cite"}
    </Button>,
    document.body
  )
}
