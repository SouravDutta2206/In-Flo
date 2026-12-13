"use client"

import { memo, useContext, useEffect, useLayoutEffect, useRef, useState } from "react"
import { observeElementRect, useVirtualizer } from "@tanstack/react-virtual"
import { ExternalLink, Quote } from "lucide-react"
import { toast } from "sonner"
import {
  ComposerCitationActions,
  selectedCitationRange,
} from "@/features/chat/messages/citations/assistant-quote-navigation"
import { Button } from "@/components/ui/button"
import { MAX_CITATION_LENGTH, type PdfCitationSource } from "@/shared/chat/composer-citation"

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
  const start = parts.join("").indexOf(needle)
  if (start < 0) return
  let offset = 0
  spans.forEach((span, i) => {
    const end = offset + parts[i].length
    if (end > start && offset < start + needle.length) span.style.backgroundColor = "rgb(250 204 21 / 35%)"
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
  const [width, setWidth] = useState(0)
  const [page, setPage] = useState(revealPage ?? 1)
  const [error, setError] = useState(false)
  const [selection, setSelection] = useState<{ page: number | null; text: string } | null>(null)
  const count = pdf?.document.numPages ?? 0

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
    count: width ? count : 0,
    observeElementRect: (instance, callback) =>
      observeElementRect(instance, (rect) => {
        setWidth(Math.max(0, instance.scrollElement!.clientWidth - 24))
        callback(rect)
      }),
    getScrollElement: () => body.current,
    estimateSize: () => width * (pdf?.aspect ?? 1),
    paddingStart: 12,
    paddingEnd: 12,
    gap: 12,
    scrollPaddingStart: 12,
  })

  const ready = count > 0 && width > 0
  const lastWidth = useRef(0)
  useLayoutEffect(() => {
    if (!ready) return
    // Keep the reading position when the panel changes width. A citation jump can reuse measured sizes.
    if (lastWidth.current && lastWidth.current !== width) {
      pages.measure()
      pages.scrollToIndex(page - 1, { align: "start" })
    }
    lastWidth.current = width
  }, [pages, ready, width, page])

  useLayoutEffect(() => {
    if (!ready || !revealPage) return
    const target = Math.min(revealPage, count)
    setPage(target)
    pages.scrollToIndex(target - 1, { align: "start" })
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

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b px-2 py-1">
        <span className="text-xs tabular-nums text-muted-foreground">
          {pdf ? `Page ${page} of ${count}` : "Loading PDF…"}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="ml-auto h-7 px-2 text-xs"
          disabled={!ready}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => cite().catch(() => toast.error("Could not cite this page."))}
        >
          <Quote aria-hidden="true" />
          {selection ? "Cite selection" : "Cite page"}
        </Button>
        <Button asChild size="icon" variant="ghost" className="size-7">
          <a href={`${url}#page=${page}`} target="_blank" rel="noreferrer" aria-label="Open PDF in browser">
            <ExternalLink aria-hidden="true" />
          </a>
        </Button>
      </div>
      <div
        ref={body}
        tabIndex={0}
        aria-label={name}
        className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]"
        onScroll={({ currentTarget: el }) => {
          const bottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1
          const active = pages.getVirtualItemForOffset(el.scrollTop + Math.min(120, el.clientHeight / 3))
          if (active) setPage(bottom ? count : active.index + 1)
        }}
      >
        <div className="relative mx-3" style={{ height: pages.getTotalSize() }}>
          {pdf &&
            pages.getVirtualItems().map((item) => (
              <div
                key={item.key}
                aria-label={`${name}, page ${item.index + 1}`}
                className="absolute w-full bg-white shadow-sm"
                style={{ top: item.start, height: item.size }}
              >
                <PdfPage
                  highlight={item.index + 1 === revealPage ? revealText : undefined}
                  pdf={pdf}
                  page={item.index + 1}
                  width={width}
                  resize={pages.resizeItem}
                  onError={setError}
                />
              </div>
            ))}
        </div>
      </div>
    </div>
  )
}
