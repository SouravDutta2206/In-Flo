"use client"

import { createContext, useContext, useEffect, type RefObject } from "react"
import { FileText, Quote } from "lucide-react"
import { toast } from "sonner"
import {
  assistantMessageAnchor,
  citationLabel,
  isPdfCitation,
  type AssistantQuote,
  type ComposerCitation,
} from "@/shared/chat/composer-citation"
import {
  ASSISTANT_QUOTE_SOURCE,
  resolveAssistantQuoteRange,
} from "@/features/chat/messages/citations/assistant-quote-range"

export const ComposerCitationActions = createContext<{
  openDocument: (id: string, name: string) => void
  appendExcerpt?: (text: string) => void
  insert: (citation: ComposerCitation) => boolean
  reveal: (citation: ComposerCitation) => void
} | null>(null)

const HIGHLIGHT_NAME = "inflo-assistant-quote"
const revealedQuoteRanges = new WeakSet<Range>()

export function selectedCitationRange(viewport: HTMLElement | null) {
  const selection = viewport?.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null
  const range = selection.getRangeAt(0)
  if (!viewport?.contains(range.commonAncestorContainer) || revealedQuoteRanges.has(range)) return null
  return range
}

export function ComposerCitationLink({ citation }: { citation: ComposerCitation }) {
  const actions = useContext(ComposerCitationActions)
  const label = citationLabel(citation)
  const pdf = isPdfCitation(citation)
  const Icon = pdf ? FileText : Quote
  return (
    <button
      type="button"
      title={citation.text || label}
      aria-label={pdf ? `Open cited PDF: ${label}` : `View cited assistant text: ${label}`}
      onPointerDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.stopPropagation()
        actions?.reveal(citation)
      }}
      className="inline-flex max-w-full items-center gap-1 rounded-sm align-baseline text-info-foreground hover:underline focus-visible:outline focus-visible:outline-1 focus-visible:outline-current"
    >
      <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      <span className="max-w-[16em] truncate">{label}</span>
    </button>
  )
}

function scrollToQuote(viewport: HTMLElement, range: Range) {
  const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth"
  const firstRect = () => range.getClientRects()[0] ?? range.getBoundingClientRect()

  // Code blocks and tables may also clip the selection horizontally.
  for (let el = range.startContainer.parentElement; el && el !== viewport; el = el.parentElement) {
    if (el.scrollWidth <= el.clientWidth || !/auto|scroll/.test(getComputedStyle(el).overflowX)) continue
    const rect = firstRect()
    const bounds = el.getBoundingClientRect()
    if (rect.left < bounds.left || rect.left >= bounds.right) {
      el.scrollBy({ left: rect.left - bounds.left - 16, behavior: "instant" })
    }
  }

  const rect = firstRect()
  const bounds = viewport.getBoundingClientRect()
  if (rect.top < bounds.top + 24 || rect.bottom > bounds.bottom) {
    viewport.scrollBy({ top: rect.top - bounds.top - Math.min(120, viewport.clientHeight / 3), behavior })
  }
}

function highlightQuote(row: Element, range: Range) {
  const registry = CSS.highlights
  let clear: () => void
  if (registry && typeof Highlight !== "undefined") {
    const highlight = new Highlight(range)
    registry.set(HIGHLIGHT_NAME, highlight)
    clear = () => {
      if (registry.get(HIGHLIGHT_NAME) === highlight) registry.delete(HIGHLIGHT_NAME)
    }
  } else {
    const selection = row.ownerDocument.getSelection()
    if (!selection) return
    selection.removeAllRanges()
    selection.addRange(range)
    const selectedRange = selection.getRangeAt(0)
    revealedQuoteRanges.add(selectedRange)
    row.setAttribute("data-citation-selection", "")
    clear = () => {
      if (selection.rangeCount && selection.getRangeAt(0) === selectedRange)
        selection.removeRange(selectedRange)
      row.removeAttribute("data-citation-selection")
    }
  }

  const animation = row.animate(
    [
      { "--inflo-quote-opacity": "0.38" },
      { "--inflo-quote-opacity": "0.38", offset: 0.45, easing: "ease-out" },
      { "--inflo-quote-opacity": "0" },
    ],
    3000
  )
  animation.onfinish = clear
  return () => {
    animation.cancel()
    clear()
  }
}

export function useAssistantQuoteHighlight(
  quote: AssistantQuote | null,
  viewportRef: RefObject<HTMLElement | null>,
  onReveal: () => void
) {
  useEffect(() => {
    if (!quote) return
    let clearHighlight: (() => void) | undefined
    const frame = requestAnimationFrame(() => {
      const viewport = viewportRef.current
      if (!viewport) return
      const row = viewport.querySelector(`#${CSS.escape(assistantMessageAnchor(quote.messageId))}`)
      if (!row) {
        toast.info("The cited response is no longer in this thread.")
        return
      }
      onReveal()
      const sources = Array.from(row.querySelectorAll<HTMLElement>(ASSISTANT_QUOTE_SOURCE))
      const preferred = sources.find((source) => source.dataset.assistantQuoteSection === quote.section)
      let range = preferred ? resolveAssistantQuoteRange(preferred, quote) : null
      if (!range) {
        const matches = sources
          .filter((source) => source !== preferred)
          .map((source) => resolveAssistantQuoteRange(source, quote))
          .filter(Boolean)
        if (matches.length === 1) range = matches[0]
      }
      if (!range) {
        row.scrollIntoView({ block: "center" })
        toast.info("The cited text has changed. Showing the source response.")
        return
      }
      scrollToQuote(viewport, range)
      clearHighlight = highlightQuote(row, range)
    })
    return () => {
      cancelAnimationFrame(frame)
      clearHighlight?.()
    }
  }, [viewportRef, onReveal, quote])
}
