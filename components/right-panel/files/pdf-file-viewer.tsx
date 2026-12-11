"use client"

import { useContext, useEffect, useRef, useState } from "react"
import { ChevronLeft, ChevronRight, ExternalLink, Quote } from "lucide-react"
import { toast } from "sonner"
import { ComposerCitationActions } from "@/components/messages/assistant-quote-navigation"
import { Button } from "@/components/ui/button"
import { MAX_ASSISTANT_QUOTE_LENGTH, type PdfCitationSource } from "@/lib/composer-citation"

type PdfDocument = Awaited<ReturnType<typeof import("unpdf")["getDocumentProxy"]>>
type PdfApi = Awaited<ReturnType<typeof import("unpdf")["getResolvedPDFJS"]>>

export function PdfFileViewer({
  url,
  name,
  source,
  revealPage,
  revealRequestId,
}: {
  url: string
  name: string
  source: PdfCitationSource
  revealPage?: number | null
  revealRequestId: number
}) {
  const actions = useContext(ComposerCitationActions)
  const body = useRef<HTMLDivElement>(null)
  const sheet = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const textLayer = useRef<HTMLDivElement>(null)
  const [pdf, setPdf] = useState<{ document: PdfDocument; api: PdfApi } | null>(null)
  const [requestedPage, setPage] = useState(revealPage ?? 1)
  const [width, setWidth] = useState(0)
  const [error, setError] = useState(false)
  const [pageText, setPageText] = useState<string | null>(null)
  const [selectionText, setSelectionText] = useState("")
  const pageCount = pdf?.document.numPages ?? 0
  const page = Math.min(requestedPage, pageCount || requestedPage)

  useEffect(() => {
    let disposed = false
    let destroy: (() => Promise<void>) | undefined
    void (async () => {
      const { getResolvedPDFJS } = await import("unpdf")
      const api = await getResolvedPDFJS()
      if (disposed) return
      const task = api.getDocument({ url, isEvalSupported: false, useSystemFonts: true })
      destroy = () => task.destroy()
      const document = await task.promise
      if (!disposed) setPdf({ document, api })
    })().catch(() => { if (!disposed) setError(true) })
    return () => {
      disposed = true
      void destroy?.().catch(() => {})
    }
  }, [url])

  useEffect(() => {
    if (revealPage != null) setPage(revealPage)
  }, [revealPage, revealRequestId])

  useEffect(() => {
    body.current?.scrollTo(0, 0)
  }, [page, revealRequestId])

  useEffect(() => {
    const el = body.current
    if (!el) return
    const observer = new ResizeObserver(() => setWidth(Math.max(0, el.clientWidth - 24)))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const container = textLayer.current
    const paper = sheet.current
    const output = canvas.current
    const context = output?.getContext("2d")
    if (!pdf || width <= 0 || !container || !paper || !output || !context) return

    setPageText(null)
    container.replaceChildren()
    let disposed = false
    let cancelRender: (() => void) | undefined
    void (async () => {
      const pdfPage = await pdf.document.getPage(page)
      const text = await pdfPage.getTextContent()
      if (disposed) return

      const scale = width / pdfPage.getViewport({ scale: 1 }).width
      const viewport = pdfPage.getViewport({ scale })
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2)
      paper.style.width = `${viewport.width}px`
      paper.style.height = `${viewport.height}px`
      paper.style.setProperty("--scale-factor", String(scale))
      output.width = Math.ceil(viewport.width * pixelRatio)
      output.height = Math.ceil(viewport.height * pixelRatio)

      const render = pdfPage.render({ canvasContext: context, viewport, transform: [pixelRatio, 0, 0, pixelRatio, 0, 0] })
      const layer = new pdf.api.TextLayer({ container, viewport, textContentSource: text })
      cancelRender = () => {
        render.cancel()
        layer.cancel()
      }
      await Promise.all([render.promise, layer.render()])
      if (!disposed) {
        const excerpt = text.items.map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "").join("")
        setPageText(excerpt.trim())
      }
    })().catch(() => { if (!disposed) setError(true) })

    return () => {
      disposed = true
      cancelRender?.()
    }
  }, [page, pdf, width])

  useEffect(() => {
    const update = () => {
      const selection = document.getSelection()
      const container = textLayer.current
      setSelectionText(container && selection && container.contains(selection.anchorNode) &&
        container.contains(selection.focusNode) ? selection.toString().trim() : "")
    }
    document.addEventListener("selectionchange", update)
    return () => document.removeEventListener("selectionchange", update)
  }, [])

  const cite = () => {
    if (pageText === null) return
    if (selectionText.length > MAX_ASSISTANT_QUOTE_LENGTH) {
      toast.info("Select a shorter passage to cite.")
      return
    }
    const excerpt = selectionText || pageText
    const text = excerpt.length > MAX_ASSISTANT_QUOTE_LENGTH
      ? `${excerpt.slice(0, MAX_ASSISTANT_QUOTE_LENGTH - 1)}…`
      : excerpt
    if (!actions?.insert({ kind: "pdf", ...source, page, text })) return
    const selection = document.getSelection()
    if (selection && textLayer.current?.contains(selection.anchorNode)) selection.removeAllRanges()
  }

  if (error) {
    return <iframe src={`${url}#page=${page}`} title={name} className="h-full w-full border-0" />
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b px-2 py-1">
        <Button type="button" size="icon" variant="ghost" className="size-7" aria-label="Previous PDF page"
          disabled={page <= 1 || !pdf} onClick={() => setPage(page - 1)}>
          <ChevronLeft aria-hidden="true" />
        </Button>
        <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
          {pdf ? `Page ${page} of ${pageCount}` : "Loading PDF…"}
        </span>
        <Button type="button" size="icon" variant="ghost" className="size-7" aria-label="Next PDF page"
          disabled={page >= pageCount || !pdf} onClick={() => setPage(page + 1)}>
          <ChevronRight aria-hidden="true" />
        </Button>
        <Button type="button" size="sm" variant="outline" className="ml-auto h-7 px-2 text-xs"
          disabled={pageText === null} onPointerDown={(event) => event.preventDefault()} onClick={cite}>
          <Quote aria-hidden="true" />
          {selectionText ? "Cite selection" : "Cite page"}
        </Button>
        <Button asChild size="icon" variant="ghost" className="size-7">
          <a href={`${url}#page=${page}`} target="_blank" rel="noreferrer" aria-label="Open PDF in browser">
            <ExternalLink aria-hidden="true" />
          </a>
        </Button>
      </div>
      <div ref={body} className="min-h-0 flex-1 overflow-y-auto p-3" aria-busy={pageText === null}>
        <div ref={sheet} className="relative mx-auto max-w-full bg-white shadow-sm" aria-label={`${name}, page ${page}`}>
          <canvas ref={canvas} className="block h-full w-full select-none" aria-hidden="true" />
          <div ref={textLayer} className="pdf-text-layer" />
        </div>
      </div>
    </div>
  )
}
