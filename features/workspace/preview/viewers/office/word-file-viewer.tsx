"use client"
// Adapted from T3 Code (MIT) and opencode (MIT). See ../../runtime/office/LICENSE.opencode.

import {
  Fragment,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react"
import { toast } from "sonner"
import {
  ComposerCitationActions,
  selectedCitationRange,
} from "@/features/chat/messages/citations/assistant-quote-navigation"
import { MAX_CITATION_LENGTH } from "@/shared/chat/composer-citation"
import {
  observeResize,
  rasterize,
  WORD_LAYER_FONT,
  WORD_LINE_HEIGHT,
  type WordLink,
} from "../../runtime/preview-utils"
import { createWorkerClient } from "../../runtime/office/worker-rpc"
import type { WordMethods, WordPageSize, WordSpan } from "../../runtime/office/document.worker"
import { ViewerLoading, ViewerNotice } from "../../viewer-chrome"
import { OfficeFile, OfficePageControls, OfficeZoom, type OfficeViewerProps } from "./office-viewer-chrome"

type PageSize = {
  readonly width: number
  readonly height: number
  readonly background?: string | undefined
}
type PaintPage = (
  index: number,
  canvas: HTMLCanvasElement,
  scale: number,
  signal: AbortSignal
) => Promise<void>

function OfficePages(props: {
  zoom: number
  pages: readonly PageSize[]
  paint: PaintPage
  kind: "slide" | "page"
  overlay?: (index: number) => ReactNode
  footer?: (index: number) => ReactNode
  scrollRef?: RefObject<((index: number, y?: number) => void) | null>
  onPageChange?: (index: number) => void
  onError: (error: unknown) => void
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const rows = useRef(new Map<number, HTMLDivElement>())
  const [width, setWidth] = useState(0)
  const [settledWidth, setSettledWidth] = useState(0)
  const [mounted, setMounted] = useState(6)

  useLayoutEffect(() => {
    const root = scroller.current
    if (!root) return
    // Pages mount in timer batches that can run before the first resize callback; at width 0 every page has zero height and early page jumps land short.
    setWidth(root.clientWidth)
    let timer: ReturnType<typeof setTimeout>
    const unobserve = observeResize(root, ([entry]) => {
      if (!entry) return
      const next = entry.contentRect.width
      setWidth(next)
      clearTimeout(timer)
      timer = setTimeout(() => setSettledWidth(next), 150)
    })
    return () => {
      clearTimeout(timer)
      unobserve()
    }
  }, [])

  useEffect(() => {
    if (mounted >= props.pages.length) return
    const timer = setTimeout(() => setMounted((n) => Math.min(props.pages.length, n + 50)), 0)
    return () => clearTimeout(timer)
  }, [mounted, props.pages.length])
  // A page laid out or mounted after the request takes the scroll when its row mounts, unless the reader moves first.
  const pendingScroll = useRef<{ index: number; y: number; top: number }>(undefined)
  // The caller already chose the page for a jump; its scroll event must not re-derive one, since a jump clamped at the bottom would read as the last page.
  const programmaticScrollTop = useRef<number>(undefined)

  useEffect(() => {
    if ((pendingScroll.current?.index ?? 0) >= props.pages.length) pendingScroll.current = undefined
  }, [props.pages])
  const cancelPendingScroll = () => {
    pendingScroll.current = undefined
  }
  const scrollToRow = (row: HTMLDivElement, page: PageSize, y: number) => {
    const root = scroller.current
    if (!root) return
    const before = root.scrollTop
    root.scrollTo({
      top: row.offsetTop + y * Math.min(1, Math.max(0, width - 48) / page.width) * props.zoom - 24,
    })
    if (root.scrollTop !== before) programmaticScrollTop.current = root.scrollTop
  }
  useImperativeHandle(props.scrollRef, () => (index: number, y = 0) => {
    const row = rows.current.get(index)
    const page = props.pages[index]
    pendingScroll.current = row && page ? undefined : { index, y, top: scroller.current?.scrollTop ?? 0 }
    if (row && page) scrollToRow(row, page, y)
  })
  return (
    <div
      ref={scroller}
      tabIndex={0}
      aria-keyshortcuts="Space Shift+Space"
      className="relative min-h-0 flex-1 overflow-auto bg-muted/60 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      data-office-pages
      onWheel={cancelPendingScroll}
      onPointerDown={cancelPendingScroll}
      onKeyDown={cancelPendingScroll}
      onScroll={() => {
        const root = scroller.current
        if (!root) return
        const programmaticTop = programmaticScrollTop.current
        if (programmaticTop !== undefined) {
          programmaticScrollTop.current = undefined
          if (Math.abs(root.scrollTop - programmaticTop) <= 1) return
        }
        if (!props.onPageChange) return
        if (
          root.scrollHeight > root.clientHeight &&
          root.scrollTop + root.clientHeight >= root.scrollHeight - 1
        ) {
          props.onPageChange(Math.min(mounted, props.pages.length) - 1)
          return
        }
        for (const [index, row] of [...rows.current].sort(([a], [b]) => a - b)) {
          if (row.offsetTop + row.offsetHeight > root.scrollTop + 24) {
            props.onPageChange(index)
            break
          }
        }
      }}
    >
      <div className="flex min-w-full w-max flex-col items-center gap-4 py-6">
        {props.pages.slice(0, mounted).map((page, index) => (
          <OfficePage
            key={index}
            page={page}
            index={index}
            root={scroller}
            register={(el) => {
              if (!el) {
                rows.current.delete(index)
                return
              }
              rows.current.set(index, el)
              const pending = pendingScroll.current
              if (pending?.index !== index) return
              pendingScroll.current = undefined
              if (scroller.current?.scrollTop === pending.top) scrollToRow(el, page, pending.y)
            }}
            scale={Math.min(1, Math.max(0, width - 48) / page.width) * props.zoom}
            rasterScale={Math.min(1, Math.max(0, (settledWidth || width) - 48) / page.width) * props.zoom}
            {...props}
          />
        ))}
      </div>
    </div>
  )
}

function OfficePage(props: {
  page: PageSize
  index: number
  root: RefObject<HTMLDivElement | null>
  register: (element: HTMLDivElement | null) => void
  scale: number
  rasterScale: number
  paint: PaintPage
  kind: "slide" | "page"
  overlay?: (index: number) => ReactNode
  footer?: (index: number) => ReactNode
  onError: (error: unknown) => void
}) {
  const { root, rasterScale, index, onError, page, paint, scale, register, overlay, footer } = props

  const row = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [near, setNear] = useState(false)
  const [ratio, setRatio] = useState(window.devicePixelRatio || 1)

  useEffect(() => {
    if (!row.current) return
    const observer = new IntersectionObserver(([entry]) => setNear(entry?.isIntersecting ?? false), {
      root: root.current,
      rootMargin: "100% 0px",
    })
    observer.observe(row.current)
    return () => observer.disconnect()
  }, [root])

  useEffect(() => {
    const query = matchMedia(`(resolution: ${ratio}dppx)`)
    const change = () => setRatio(window.devicePixelRatio || 1)
    query.addEventListener("change", change)
    return () => query.removeEventListener("change", change)
  }, [ratio])

  useEffect(() => {
    const target = canvas.current
    if (!target || !page || !near || ratio <= 0 || rasterScale <= 0) return
    const controller = new AbortController()
    void paint(index, target, rasterScale, controller.signal).catch((cause: unknown) => {
      if (!controller.signal.aborted) onError(cause)
    })
    return () => controller.abort()
  }, [near, index, page, paint, rasterScale, onError, ratio])

  useEffect(() => {
    const target = canvas.current
    if (!near && target) {
      target.width = 0
      target.height = 0
    }
  }, [near])
  return (
    <div className="flex shrink-0 flex-col gap-3" style={{ width: page.width * scale }}>
      <div
        ref={(el) => {
          row.current = el
          register(el)
        }}
        role="group"

        className="relative shrink-0 shadow-md"
        style={{
          width: page.width * scale,
          height: page.height * scale,
          background: page.background ?? "#fff",
        }}
      >
        <canvas
          ref={canvas}
          aria-label={"Document page " + (index + 1)}
          className="absolute inset-0 block size-full"
        />
        {near ? overlay?.(index) : null}
      </div>
      {footer?.(index)}
    </div>
  )
}

type Opened = {
  pages: readonly WordPageSize[]
  paint: PaintPage
  engine: ReturnType<typeof createWorkerClient<WordMethods>>
}

function WordDocument(props: {
  bytes: ArrayBuffer
  name: string

  onError: (cause: unknown) => void
}) {
  const { onError, bytes } = props
  const [index, setIndex] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [opened, setOpened] = useState<Opened>()
  const scroll = useRef<((index: number, y?: number) => void) | null>(null)
  const view = useRef<HTMLDivElement>(null)
  const actions = useContext(ComposerCitationActions)
  const [selected, setSelected] = useState(false)
  const [query, setQuery] = useState("")
  const [hits, setHits] = useState<number[]>([])
  const [match, setMatch] = useState(0)
  const [busy, setBusy] = useState(false)
  const term = query.trim().toLowerCase().replace(/\s/g, "")
  useEffect(() => {
    const update = () =>
      setSelected(!!selectedCitationRange(view.current?.querySelector("[data-office-pages]") ?? null))
    document.addEventListener("selectionchange", update)
    return () => document.removeEventListener("selectionchange", update)
  }, [])
  function quote() {
    const range = selectedCitationRange(view.current?.querySelector("[data-office-pages]") ?? null)
    if (!range) return
    const text = range.toString().trim()
    if (text.length > MAX_CITATION_LENGTH) return toast.info("Select a shorter passage.")
    if (text) actions?.appendExcerpt?.("\n" + props.name + "\n> " + text.replaceAll("\n", "\n> ") + "\n")
  }
  useEffect(() => {
    setHits([])
    setMatch(0)
    setBusy(false)
    if (!opened || !term) return
    const ctrl = new AbortController()
    setBusy(true)
    const timer = setTimeout(() => {
      void (async () => {
        const matches: number[] = []
        for (let i = 0; i < opened.pages.length; i++) {
          const spans = await opened.engine.call("text", { index: i }, { signal: ctrl.signal })
          if (
            spans
              .map((span) => span.text)
              .join("")
              .toLowerCase()
              .replace(/\s/g, "")
              .includes(term)
          )
            matches.push(i)
        }
        if (ctrl.signal.aborted) return
        setHits(matches)
        if (matches.length) {
          scroll.current?.(matches[0], 0)
          setIndex(matches[0])
        }
      })()
        .catch(() => {
          if (!ctrl.signal.aborted) toast.error("Cannot search this document.")
        })
        .finally(() => {
          if (!ctrl.signal.aborted) setBusy(false)
        })
    }, 300)
    return () => {
      clearTimeout(timer)
      ctrl.abort()
    }
  }, [term, opened])
  function jump(step: number) {
    if (!hits.length) return
    const next = (match + hits.length + step) % hits.length
    setMatch(next)
    setIndex(hits[next])
    scroll.current?.(hits[next], 0)
  }
  // The latest followed bookmark; one followed before layout reaches its page is retried once layout finishes,
  // unless the reader moves from where they followed it (`top`), even if they later return there.
  const following = useRef<{
    request: number
    laidOut: boolean
    pending?: string | undefined
    top?: number | undefined
  }>({ request: 0, laidOut: false })

  useEffect(() => {
    const controller = new AbortController()
    const bookmarks = following.current
    bookmarks.request++
    bookmarks.laidOut = false
    bookmarks.pending = undefined
    const worker = new Worker(new URL("../../runtime/office/document.worker.ts", import.meta.url), {
      type: "module",
    })
    const engine = createWorkerClient<WordMethods>(worker)
    const fail = (error: unknown) => {
      if (!controller.signal.aborted) onError(error)
    }
    worker.addEventListener("error", fail)
    worker.addEventListener("messageerror", fail)
    const buffer = bytes.slice(0)
    const paint = async (
      index: number,
      canvas: HTMLCanvasElement,
      scale: number,
      signal: AbortSignal,
      again = false
    ): Promise<void> => {
      const painted = await engine.call(
        "paint",
        { index, scale, ratio: window.devicePixelRatio || 1 },
        { key: `paint:${index}`, signal }
      )
      void engine.call("build", { index: index + 1 }, { key: "build", signal }).catch(() => undefined)
      if (!painted) return
      const context = canvas.getContext("2d")
      if (!context || signal.aborted) {
        painted.bitmap.close()
        return
      }
      canvas.width = painted.bitmap.width
      canvas.height = painted.bitmap.height
      context.drawImage(painted.bitmap, 0, 0)
      painted.bitmap.close()
      if (again || !painted.vectors.length) return
      const bitmaps = await Promise.all(painted.vectors.map(rasterize))
      if (signal.aborted) {
        bitmaps.forEach((value) => value.bitmap?.close())
        return
      }
      await engine.call("vectors", bitmaps, {
        transfer: bitmaps.flatMap((value) => (value.bitmap ? [value.bitmap] : [])),
        signal,
      })
      if (!signal.aborted) await paint(index, canvas, scale, signal, true)
    }
    void engine
      .call("open", { bytes: buffer }, { transfer: [buffer], signal: controller.signal })
      .then(async (first) => {
        if (controller.signal.aborted) return
        setOpened({ pages: first.pages, paint, engine })

        bookmarks.laidOut = !first.loading
        if (!first.loading) return
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        while (!controller.signal.aborted) {
          const step = await engine.call("layout", undefined, { signal: controller.signal })
          if (!step.done) continue
          if (step.pages.length > 1000) throw new Error("Preview limited to 1,000 pages.")
          setOpened({ pages: step.pages, paint, engine })

          bookmarks.laidOut = true
          const { pending, request } = bookmarks
          bookmarks.pending = undefined
          if (pending === undefined) break
          const target = await engine.call("bookmark", { name: pending })
          if (target && request === bookmarks.request && bookmarks.top === scrollTop(view.current))
            scroll.current?.(target.index, target.y)
          break
        }
      })
      .catch(fail)
    return () => {
      controller.abort()
      engine.close()
    }
  }, [bytes, onError])
  if (!opened) return <ViewerLoading />
  const follow = (link: WordLink) => {
    if (link.kind === "external") {
      window.open(link.url, "_blank", "noopener,noreferrer")
      return
    }
    const bookmarks = following.current
    const request = ++bookmarks.request
    bookmarks.pending = undefined
    bookmarks.top = scrollTop(view.current)
    const find = () => opened.engine.call("bookmark", { name: link.bookmark })
    const laidOut = bookmarks.laidOut
    void find()
      .then(async (found) => {
        if (request !== bookmarks.request) return
        if (!found && !bookmarks.laidOut) {
          bookmarks.pending = link.bookmark
          return
        }
        // Layout finished while this lookup waited, so the destination may be laid out now.
        const target = found ?? (laidOut ? undefined : await find())
        if (target && request === bookmarks.request && bookmarks.top === scrollTop(view.current))
          scroll.current?.(target.index, target.y)
      })
      .catch(onError)
  }
  // Scroll events reach this capture listener from the pages scroller, including native scrollbar drags.
  const cancelFollowingOnMove = () => {
    const bookmarks = following.current
    if (scrollTop(view.current) === bookmarks.top) return
    bookmarks.request++
    bookmarks.pending = undefined
  }
  return (
    <div
      ref={view}
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col outline-none"
      onScrollCapture={cancelFollowingOnMove}
    >
      <div className="flex items-center gap-2 border-b px-3 py-1 text-xs">
        <input
          type="search"
          className="min-w-0 flex-1 bg-transparent py-1"
          placeholder="Find in Word document"
          aria-label="Find in Word document"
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
              {busy ? "Searching…" : hits.length ? match + 1 + " / " + hits.length + " pages" : "No matches"}
            </span>
            <button disabled={!hits.length} aria-label="Previous matching page" onClick={() => jump(-1)}>
              ↑
            </button>
            <button disabled={!hits.length} aria-label="Next matching page" onClick={() => jump(1)}>
              ↓
            </button>
          </>
        )}
        {selected && actions?.appendExcerpt && (
          <button onPointerDown={(e) => e.preventDefault()} onClick={quote}>
            Quote in chat
          </button>
        )}
      </div>
      <div className="flex justify-end gap-2 border-b p-1 text-xs">
        <OfficePageControls
          label="Page"
          index={index}
          count={opened.pages.length}
          onChange={(next) => {
            setIndex(next)
            scroll.current?.(next, 0)
          }}
        />
        <OfficeZoom zoom={zoom} setZoom={setZoom} />
      </div>
      <OfficePages
        zoom={zoom}
        onPageChange={setIndex}
        pages={opened.pages}
        paint={opened.paint}
        kind="page"
        scrollRef={scroll}
        onError={onError}
        overlay={(index) => (
          <WordTextLayer
            term={term}
            engine={opened.engine}
            index={index}
            page={opened.pages[index]}
            follow={follow}
          />
        )}
      />
    </div>
  )
}

const scrollTop = (view: HTMLElement | null) => view?.querySelector("[data-office-pages]")?.scrollTop

function WordTextLayer(props: {
  term: string
  engine: Opened["engine"]
  index: number
  page: WordPageSize | undefined
  follow: (link: WordLink) => void
}) {
  const { engine, index, page, follow, term } = props
  const [spans, setSpans] = useState<readonly WordSpan[]>([])

  useEffect(() => {
    if (!page) return
    const controller = new AbortController()
    void engine
      .call("text", { index: index }, { signal: controller.signal })
      .then(setSpans)
      .catch(() => undefined)
    return () => controller.abort()
  }, [engine, index, page])
  return (
    <div
      className="absolute inset-0 select-text overflow-hidden whitespace-pre text-transparent selection:bg-primary/30 selection:text-transparent"
      style={{
        containerType: "inline-size",
        fontFamily: WORD_LAYER_FONT,
        fontSize: 0,
        lineHeight: WORD_LINE_HEIGHT,
      }}
    >
      {spans.map((span, index) => {
        const text = (
          <span
            dir={span.dir}
            role={span.link ? "link" : undefined}
            tabIndex={span.link ? 0 : undefined}
            title={span.title}
            className="absolute origin-top-left"
            style={{
              background:
                term && span.text.toLowerCase().replace(/\s/g, "").includes(term)
                  ? "rgb(250 204 21 / 35%)"
                  : undefined,
              left: `${span.left * 100}%`,
              top: `${span.top * 100}%`,
              fontSize: `${span.size * 100}cqw`,
              transform: span.transform,
              cursor: span.link ? "pointer" : "text",
            }}
            onClick={(event) => {
              if (span.link && event.button === 0 && (getSelection()?.isCollapsed ?? true)) follow(span.link)
            }}
            onKeyDown={(event) => {
              if (span.link && event.key === "Enter") {
                event.preventDefault()
                follow(span.link)
              }
            }}
          >
            {span.text}
          </span>
        )
        return (
          <Fragment key={index}>
            {text}
            {span.after === "br" ? <br /> : span.after === "tab" ? "\t" : null}
          </Fragment>
        )
      })}
    </div>
  )
}

export default function WordFileViewer(props: OfficeViewerProps) {
  return (
    <OfficeFile {...props} kind="docx">
      {({ bytes, truncated }, onError) => (
        <>
          {truncated && <ViewerNotice>Only part of this document is shown.</ViewerNotice>}
          <WordDocument name={props.name} bytes={bytes} onError={onError} />
        </>
      )}
    </OfficeFile>
  )
}
