"use client"

import { memo, useContext, useEffect, useLayoutEffect, useRef, useState } from "react"
import { observeElementRect, useVirtualizer } from "@tanstack/react-virtual"
import { ChevronLeft, ChevronRight, ExternalLink, Quote } from "lucide-react"
import { toast } from "sonner"
import {
  ComposerCitationActions,
  selectedCitationRange,
} from "@/features/chat/messages/citations/assistant-quote-navigation"
import { Button } from "@/components/ui/button"
import { MAX_CITATION_LENGTH, type PdfCitationSource } from "@/shared/chat/composer-citation"
import { ViewerZoomControls } from "../viewer-chrome"

type PdfApi = Awaited<ReturnType<(typeof import("unpdf"))["getResolvedPDFJS"]>>
type Pdf = {
  document: Awaited<ReturnType<(typeof import("unpdf"))["getDocumentProxy"]>>
  api: PdfApi
  aspect: number
}

function highlightPassage(container: HTMLElement, text: string) {
  const normalize = (s: string) => s.replace(/[\s\u00ad-]+/g, "").toLowerCase()
  const needle = normalize(text)
  if (!needle) return
  const spans = Array.from(container.querySelectorAll<HTMLElement>("span:not(:has(span))"))
  const parts = spans.map((span) => normalize(span.textContent ?? ""))
  const full = parts.join("")
  let start = full.indexOf(needle)
  if (start < 0) return
  let offset = 0
  spans.forEach((span, i) => {
    const end = offset + parts[i].length
    while (start >= 0 && start + needle.length <= offset) start = full.indexOf(needle, start + needle.length)
    if (start >= 0 && end > start && offset < start + needle.length)
      span.style.backgroundColor = "rgb(250 204 21 / 35%)"
    offset = end
  })
}

const PdfPage = memo(function PdfPage({
  pdf,
  page,
  width,
  resize,
  onError,
  highlight,
}: {
  pdf: Pdf
  highlight?: string
  page: number
  width: number
  resize: (index: number, height: number) => void
  onError: (failed: boolean) => void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const layer = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const output = canvas.current!
    const container = layer.current!
    let disposed = false
    let cancel: (() => void) | undefined
    void (async () => {
      const sheet = await pdf.document.getPage(page)
      if (disposed) return
      const scale = width / sheet.getViewport({ scale: 1 }).width
      const viewport = sheet.getViewport({ scale })
      resize(page - 1, viewport.height)
      const ratio = Math.min(window.devicePixelRatio || 1, 2)
      output.width = Math.ceil(width * ratio)
      output.height = Math.ceil(viewport.height * ratio)
      container.style.setProperty("--scale-factor", String(scale))
      const render = sheet.render({
        canvasContext: output.getContext("2d")!,
        viewport,
        transform: [ratio, 0, 0, ratio, 0, 0],
      })
      const text = new pdf.api.TextLayer({
        container,
        viewport,
        textContentSource: sheet.streamTextContent(),
      })
      cancel = () => {
        render.cancel()
        text.cancel()
      }
      await Promise.all([render.promise, text.render()])
      if (!disposed && highlight) highlightPassage(container, highlight)
    })().catch(() => {
      if (!disposed) onError(true)
    })
    return () => {
      disposed = true
      cancel?.()
      container.replaceChildren()
    }
  }, [pdf, page, width, resize, onError, highlight])

  return (
    <>
      <canvas ref={canvas} className="block h-full w-full select-none" aria-hidden="true" />
      <div ref={layer} className="pdf-text-layer" data-page={page} />
    </>
  )
})

export function PdfFileViewer({
  url,
  name,
  source,
  revealPage,
  revealText,
  revealRequestId,
}: {
  url: string
  name: string
  source: PdfCitationSource
  revealText?: string
  revealPage?: number | null
  revealRequestId: number
}) {
  const actions = useContext(ComposerCitationActions)
  const body = useRef<HTMLDivElement>(null)
  const [pdf, setPdf] = useState<Pdf | null>(null)
  const [containerWidth, setContainerWidth] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [page, setPage] = useState(revealPage ?? 1)
  const [pageDraft, setPageDraft] = useState<string | null>(null)
  const [error, setError] = useState(false)
  const [selection, setSelection] = useState<{ page: number | null; text: string } | null>(null)
  const count = pdf?.document.numPages ?? 0
  const pageWidth = containerWidth > 0 ? Math.max(1, Math.round(containerWidth * zoom)) : 0
  const [query, setQuery] = useState("")
  const [hits, setHits] = useState<number[]>([])
  const [searching, setSearching] = useState(false)
  const [match, setMatch] = useState(0)
  const programmaticScroll = useRef(false)
  const term = query
    .trim()
    .toLowerCase()
    .replace(/[\s\u00ad-]+/g, "")
  useEffect(() => {
    let disposed = false
    let task: ReturnType<PdfApi["getDocument"]> | undefined
    void (async () => {
      const { getResolvedPDFJS } = await import("unpdf")
      const api = await getResolvedPDFJS()
      if (disposed) return
      task = api.getDocument({ url, isEvalSupported: false, useSystemFonts: true })
      const document = await task.promise
      const first = (await document.getPage(1)).getViewport({ scale: 1 })
      if (!disposed) setPdf({ document, api, aspect: first.height / first.width })
    })().catch(() => {
      if (!disposed) setError(true)
    })
    return () => {
      disposed = true
      void task?.destroy().catch(() => {})
    }
  }, [url])

  const pages = useVirtualizer({
    count: pageWidth ? count : 0,
    observeElementRect: (instance, callback) =>
      observeElementRect(instance, (rect) => {
        setContainerWidth(Math.max(0, instance.scrollElement!.clientWidth - 24))
        callback(rect)
      }),
    getScrollElement: () => body.current,
    estimateSize: () => pageWidth * (pdf?.aspect ?? 1),
    paddingStart: 12,
    paddingEnd: 12,
    gap: 12,
    scrollPaddingStart: 12,
  })

  const ready = count > 0 && pageWidth > 0

  function goToPage(target: number) {
    if (!count) return
    const next = Math.max(1, Math.min(count, target))
    setPage(next)
    setPageDraft(null)
    if (!ready) return
    programmaticScroll.current = true
    pages.scrollToIndex(next - 1, { align: "start" })
    requestAnimationFrame(() => {
      programmaticScroll.current = false
    })
  }

  useEffect(() => {
    setHits([])
    setMatch(0)
    setSearching(false)
    if (!pdf || !term) return
    let active = true
    setSearching(true)
    const timer = setTimeout(() => {
      void (async () => {
        const matches: number[] = []
        for (let n = 1; n <= count && active; n++) {
          const content = await (await pdf.document.getPage(n)).getTextContent()
          const value = content.items
            .map((item) => ("str" in item ? item.str : ""))
            .join("")
            .toLowerCase()
            .replace(/[\s\u00ad-]+/g, "")
          if (value.includes(term)) matches.push(n)
        }
        if (active) {
          setHits(matches)
          if (matches.length) {
            setPage(matches[0])
            setPageDraft(null)
            programmaticScroll.current = true
            pages.scrollToIndex(matches[0] - 1, { align: "start" })
            requestAnimationFrame(() => {
              programmaticScroll.current = false
            })
          }
        }
      })()
        .catch(() => {
          if (active) toast.error("Unable to search this PDF.")
        })
        .finally(() => {
          if (active) setSearching(false)
        })
    }, 300)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [pdf, term, count, pages])
  function jump(delta: number) {
    if (!hits.length) return
    const next = (match + delta + hits.length) % hits.length
    setMatch(next)
    goToPage(hits[next])
  }

  const lastWidth = useRef(0)
  useLayoutEffect(() => {
    if (!ready) return
    // Keep the reading position when the panel width or zoom changes. A citation jump can reuse measured sizes.
    if (lastWidth.current && lastWidth.current !== pageWidth) {
      pages.measure()
      programmaticScroll.current = true
      pages.scrollToIndex(page - 1, { align: "start" })
      requestAnimationFrame(() => {
        programmaticScroll.current = false
      })
    }
    lastWidth.current = pageWidth
  }, [pages, ready, pageWidth, page])

  useLayoutEffect(() => {
    if (!ready || !revealPage) return
    const target = Math.min(revealPage, count)
    setPage(target)
    setPageDraft(null)
    programmaticScroll.current = true
    pages.scrollToIndex(target - 1, { align: "start" })
    requestAnimationFrame(() => {
      programmaticScroll.current = false
    })
  }, [pages, ready, count, revealPage, revealRequestId])

  useEffect(() => {
    const update = () => {
      const range = selectedCitationRange(body.current)
      if (!range) return setSelection(null)
      const start = range.startContainer
      const layer = (start instanceof Element ? start : start.parentElement)?.closest<HTMLElement>(
        ".pdf-text-layer"
      )
      const text = document.getSelection()?.toString().trim()
      const page = layer?.contains(range.endContainer) ? Number(layer.dataset.page) : null
      setSelection(text ? { page, text } : null)
    }
    document.addEventListener("selectionchange", update)
    return () => document.removeEventListener("selectionchange", update)
  }, [])

  const cite = async () => {
    if (!pdf) return
    if (selection?.page === null) return toast.info("Select a passage on one page to cite.")
    let text = selection?.text
    if (text && text.length > MAX_CITATION_LENGTH) return toast.info("Select a shorter passage to cite.")
    if (!text) {
      const sheet = await pdf.document.getPage(page)
      const content = await sheet.getTextContent()
      text = content.items
        .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""))
        .join("")
        .trim()
      if (text.length > MAX_CITATION_LENGTH) text = text.slice(0, MAX_CITATION_LENGTH - 1) + "…"
    }
    if (body.current) actions?.insert({ kind: "pdf", ...source, page: selection?.page ?? page, text })
  }

  if (error)
    return (
      <iframe
        key={revealRequestId}
        src={`${url}#page=${revealPage ?? page}`}
        title={name}
        className="h-full w-full border-0"
      />
    )

  const commitPageDraft = (raw: string) => {
    setPageDraft(null)
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed)) goToPage(parsed)
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-2 py-1 text-xs text-muted-foreground">
        {pdf ? (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              className="grid size-6 place-items-center rounded hover:bg-accent hover:text-foreground disabled:opacity-35"
              aria-label="Previous page"
              disabled={!ready || page <= 1}
              onClick={() => goToPage(page - 1)}
            >
              <ChevronLeft className="size-4" />
            </button>
            <form
              className="flex items-center gap-1 whitespace-nowrap tabular-nums"
              onSubmit={(event) => {
                event.preventDefault()
                commitPageDraft(pageDraft ?? String(page))
              }}
            >
              <span>Page</span>
              <input
                type="number"
                aria-label="Page number"
                min={1}
                max={count}
                disabled={!ready}
                value={pageDraft ?? String(page)}
                onChange={(event) => setPageDraft(event.target.value)}
                onBlur={(event) => commitPageDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setPageDraft(null)
                    event.currentTarget.blur()
                  }
                }}
                className="h-6 w-11 rounded border border-border/60 bg-background px-1 text-center font-mono text-xs text-foreground outline-none focus:ring-1 focus:ring-ring [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
              />
              <span aria-live="polite">/ {count}</span>
            </form>
            <button
              type="button"
              className="grid size-6 place-items-center rounded hover:bg-accent hover:text-foreground disabled:opacity-35"
              aria-label="Next page"
              disabled={!ready || page >= count}
              onClick={() => goToPage(page + 1)}
            >
              <ChevronRight className="size-4" />
            </button>
          </div>
        ) : (
          <span className="text-xs tabular-nums text-muted-foreground">Loading PDF…</span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {pdf && (
            <ViewerZoomControls
              zoom={zoom}
              min={0.5}
              max={3}
              onZoomIn={() => setZoom((z) => Math.min(3, Math.round((z + 0.25) * 100) / 100))}
              onZoomOut={() => setZoom((z) => Math.max(0.5, Math.round((z - 0.25) * 100) / 100))}
              onReset={() => setZoom(1)}
            />
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs text-foreground"
            disabled={!ready}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => cite().catch(() => toast.error("Could not cite this page."))}
          >
            <Quote aria-hidden="true" />
            {selection ? "Cite selection" : "Cite page"}
          </Button>
          <Button asChild size="icon" variant="ghost" className="size-7 text-foreground">
            <a href={`${url}#page=${page}`} target="_blank" rel="noreferrer" aria-label="Open PDF in browser">
              <ExternalLink aria-hidden="true" />
            </a>
          </Button>
        </div>
      </div>
      <div className="flex items-center gap-2 border-b px-3 py-1 text-xs">
        <input
          className="min-w-0 flex-1 bg-transparent py-1"
          type="search"
          placeholder="Find in PDF"
          aria-label="Find in PDF"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") jump(e.shiftKey ? -1 : 1)
            if (e.key === "Escape") setQuery("")
          }}
        />
        {term && (
          <>
            <span aria-live="polite">
              {searching
                ? "Searching…"
                : hits.length
                  ? match + 1 + " / " + hits.length + " pages"
                  : "No matches"}
            </span>
            <button disabled={!hits.length} aria-label="Previous matching page" onClick={() => jump(-1)}>
              ↑
            </button>
            <button disabled={!hits.length} aria-label="Next matching page" onClick={() => jump(1)}>
              ↓
            </button>
          </>
        )}
      </div>
      <div
        ref={body}
        tabIndex={0}
        aria-label={name}
        className="min-h-0 flex-1 overflow-auto bg-muted/40 [scrollbar-gutter:stable]"
        onScroll={({ currentTarget: el }) => {
          if (programmaticScroll.current) return
          const bottom =
            el.scrollHeight > el.clientHeight && el.scrollTop + el.clientHeight >= el.scrollHeight - 1
          const active = pages.getVirtualItemForOffset(el.scrollTop + Math.min(120, el.clientHeight / 3))
          if (active) setPage(bottom ? count : active.index + 1)
        }}
      >
        <div className="mx-auto px-3" style={{ width: pageWidth ? pageWidth + 24 : "100%" }}>
          <div className="relative" style={{ height: pages.getTotalSize(), width: pageWidth || "100%" }}>
            {pdf &&
              pages.getVirtualItems().map((item) => (
                <div
                  key={item.key}
                  aria-label={`${name}, page ${item.index + 1}`}
                  className="absolute left-0 bg-white shadow-sm"
                  style={{ top: item.start, width: pageWidth, height: item.size }}
                >
                  <PdfPage
                    highlight={
                      hits.includes(item.index + 1)
                        ? term
                        : item.index + 1 === revealPage
                          ? revealText
                          : undefined
                    }
                    pdf={pdf}
                    page={item.index + 1}
                    width={pageWidth}
                    resize={pages.resizeItem}
                    onError={setError}
                  />
                </div>
              ))}
          </div>
        </div>
      </div>
    </div>
  )
}
