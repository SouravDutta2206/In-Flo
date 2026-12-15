"use client"

import {
  isPreviewError,
  OFFICE_PREVIEW_MAX_BYTES,
  readBoundedDocument,
  runWorker,
  type OfficePreviewKind,
} from "../../runtime/preview-utils"
import type { prepareOffice } from "../../runtime/office-archive"
export type PreparedOffice = Awaited<ReturnType<typeof prepareOffice>>
import { ChevronLeft, ChevronRight } from "lucide-react"
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { cn } from "@/lib/utils"
import { formatFileSize } from "../../../explorer/explorer-model"
import {
  ViewerEmpty,
  ViewerError,
  ViewerLoading,
  ViewerSubheader,
  ViewerZoomControls,
} from "../../viewer-chrome"

export type OfficeViewerProps = {
  src: string
  name: string
  size?: number
  downloadUrl?: string
}

export function OfficeFile<T = PreparedOffice>({
  src,
  name,
  size,
  downloadUrl,
  kind,
  children,
}: OfficeViewerProps & {
  kind: OfficePreviewKind
  children: (value: T, onError: (error: unknown) => void) => ReactNode
}) {
  const [attempt, retry] = useState(0)
  const [large, setLarge] = useState(false)
  const password = useRef<string | undefined>(undefined)
  const [result, setResult] = useState<{ value: T } | { error: string }>()
  const onError = useCallback(
    (error: unknown) =>
      setResult({
        error: isPreviewError(error)
          ? error.code
          : error instanceof Error
            ? error.message
            : "Unable to display this document.",
      }),
    []
  )
  useEffect(() => {
    const ctrl = new AbortController()
    setResult(undefined)
    async function open() {
      const bytes = await readBoundedDocument(
        src,
        ctrl.signal,
        large ? 128 * 1024 * 1024 : OFFICE_PREVIEW_MAX_BYTES,
        { sizeBytes: size }
      )
      ctrl.signal.throwIfAborted()
      const worker = new Worker(new URL("../../runtime/prepare-office.worker.ts", import.meta.url))
      const value = await runWorker<T>(worker, { kind, bytes, password: password.current }, ctrl.signal, [
        bytes,
      ])
      if (!ctrl.signal.aborted) {
        password.current = undefined
        setResult({ value })
      }
    }
    void open().catch((error) => {
      if (!ctrl.signal.aborted) onError(error)
    })
    return () => ctrl.abort()
  }, [attempt, large, src, name, size, kind, onError])
  if (!result) return <ViewerLoading label={"Opening " + name + "…"} />
  if ("error" in result) {
    const code = result.error
    if (code === "password-required" || code === "password-incorrect")
      return (
        <form
          className="m-auto flex flex-col gap-3 p-4 text-sm"
          onSubmit={(event) => {
            event.preventDefault()
            password.current = String(new FormData(event.currentTarget).get("password"))
            event.currentTarget.reset()
            retry((n) => n + 1)
          }}
        >
          <label>
            {code === "password-incorrect" ? "Incorrect password. Try again." : "Enter the document password"}
            <input
              autoFocus
              className="block rounded border bg-background p-2"
              type="password"
              name="password"
              autoComplete="off"
            />
          </label>
          <button className="rounded bg-primary p-2 text-primary-foreground">Unlock</button>
        </form>
      )
    if (code === "document-too-large" && !large && (!size || size <= 128 * 1024 * 1024))
      return (
        <div className="m-auto p-4 text-sm">
          Large document. Loading it may use significant memory.{" "}
          <button className="underline" onClick={() => setLarge(true)}>
            Load anyway
          </button>
        </div>
      )
    return (
      <ViewerError
        message={
          code === "document-too-large"
            ? "Document exceeds the 128 MiB preview limit."
            : code === "office-timeout"
              ? "Document rendering timed out."
              : /^[a-z-]+$/.test(code)
                ? "Unable to preview this file (" + code.replaceAll("-", " ") + ")."
                : code
        }
        downloadUrl={downloadUrl ?? src}
        fileName={name}
        onRetry={() => retry((n) => n + 1)}
      />
    )
  }
  return <>{children(result.value, onError)}</>
}

export function OfficeFileLabel({ name, size }: Pick<OfficeViewerProps, "name" | "size">) {
  return (
    <>
      <span title={name} className="truncate">
        {name}
      </span>
      {size !== undefined && <span className="shrink-0">{formatFileSize(size)}</span>}
    </>
  )
}

export function OfficeZoom({
  zoom,
  setZoom,
  onFullscreen,
}: {
  zoom: number
  setZoom: (value: number) => void
  onFullscreen?: () => void
}) {
  return (
    <ViewerZoomControls
      zoom={zoom}
      min={0.5}
      max={3}
      onZoomIn={() => setZoom(Math.min(3, zoom + 0.25))}
      onZoomOut={() => setZoom(Math.max(0.5, zoom - 0.25))}
      onReset={() => setZoom(1)}
      onFullscreen={onFullscreen}
    />
  )
}

export function OfficePageControls({
  label,
  index,
  count,
  onChange,
}: {
  label: "Page" | "Slide"
  index: number
  count: number
  onChange: (index: number) => void
}) {
  const buttonClass = "grid size-6 place-items-center rounded hover:bg-accent disabled:opacity-35"
  return (
    <div className="flex shrink-0 items-center gap-1">
      <button
        type="button"
        className={buttonClass}
        aria-label={`Previous ${label.toLowerCase()}`}
        disabled={index === 0}
        onClick={() => onChange(index - 1)}
      >
        <ChevronLeft className="size-4" />
      </button>
      <span className="whitespace-nowrap tabular-nums" aria-live="polite">
        {label} {index + 1} / {count}
      </span>
      <button
        type="button"
        className={buttonClass}
        aria-label={`Next ${label.toLowerCase()}`}
        disabled={index === count - 1}
        onClick={() => onChange(index + 1)}
      >
        <ChevronRight className="size-4" />
      </button>
    </div>
  )
}

export function OfficeSheetTabs({
  names,
  selected,
  onSelect,
}: {
  names: string[]
  selected: number
  onSelect: (index: number) => void
}) {
  return (
    <nav aria-label="Sheets" className="flex shrink-0 gap-1 overflow-x-auto border-t bg-background px-2 py-1">
      {names.map((name, index) => (
        <button
          key={index}
          type="button"
          aria-current={selected === index ? "true" : undefined}
          className={cn(
            "shrink-0 whitespace-nowrap rounded px-3 py-1 text-xs hover:bg-accent",
            selected === index ? "bg-accent font-medium text-foreground" : "text-muted-foreground"
          )}
          onClick={() => onSelect(index)}
        >
          {name}
        </button>
      ))}
    </nav>
  )
}

export function useOfficeViewport<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useEffect(() => {
    const element = ref.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      setSize({ width, height })
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return { ref, ...size }
}

function SlideViewport({ aspect, zoom, children }: { aspect: number; zoom: number; children: ReactNode }) {
  const { ref, width, height } = useOfficeViewport<HTMLDivElement>()
  const fitWidth = Math.max(1, Math.min(width - 24, (height - 24) * aspect))
  return (
    <div ref={ref} className="min-h-0 flex-1 overflow-auto bg-muted/40">
      <div className="grid min-h-full w-max min-w-full place-items-center p-3">
        <div
          className="overflow-hidden bg-white text-neutral-900 shadow"
          style={{ width: fitWidth * zoom, aspectRatio: aspect }}
        >
          {width > 0 && height > 0 && children}
        </div>
      </div>
    </div>
  )
}

export function OfficeSlides({
  name,
  size,
  slides,
  aspect,
  renderSlide,
}: Pick<OfficeViewerProps, "name" | "size"> & {
  slides: readonly { name: string; notes?: string; hidden?: boolean; text?: string }[]
  aspect: number
  renderSlide: (index: number, thumbnail: boolean, zoom: number) => ReactNode
}) {
  const [index, setIndex] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [fullscreen, setFullscreen] = useState(false)
  const selected = slides[index]
  const fullscreenButton = useRef<HTMLDivElement>(null)
  if (!selected) return <ViewerEmpty title="This presentation has no slides" />

  function navigate(event: KeyboardEvent) {
    const next = {
      ArrowLeft: index - 1,
      ArrowUp: index - 1,
      PageUp: index - 1,
      ArrowRight: index + 1,
      ArrowDown: index + 1,
      PageDown: index + 1,
      Home: 0,
      End: slides.length - 1,
    }[event.key]
    if (next === undefined) return
    event.preventDefault()
    event.stopPropagation()
    setIndex(Math.max(0, Math.min(slides.length - 1, next)))
  }

  const navigation = (
    <OfficePageControls label="Slide" index={index} count={slides.length} onChange={setIndex} />
  )
  return (
    <div className="flex min-h-0 flex-1 flex-col" tabIndex={0} onKeyDown={navigate}>
      <ViewerSubheader
        left={<OfficeFileLabel name={name} size={size} />}
        right={
          <>
            {navigation}
            <div ref={fullscreenButton}>
              <OfficeZoom zoom={zoom} setZoom={setZoom} onFullscreen={() => setFullscreen(true)} />
            </div>
          </>
        }
      />
      <SlideViewport aspect={aspect} zoom={zoom}>
        {!fullscreen && renderSlide(index, false, zoom)}
      </SlideViewport>
      <nav
        aria-label="Slide thumbnails"
        className="flex shrink-0 gap-2 overflow-x-auto border-t bg-background p-2"
      >
        {slides.map((slide, slideIndex) => (
          <button
            key={slideIndex}
            type="button"
            aria-label={`Slide ${slideIndex + 1} · ${slide.name}`}
            aria-current={slideIndex === index ? "true" : undefined}
            title={slide.name}
            className={cn(
              "w-24 shrink-0 overflow-hidden rounded border bg-muted/30 p-0.5 text-left text-2xs",
              slideIndex === index
                ? "border-primary ring-1 ring-primary/50"
                : "border-border hover:border-primary/50"
            )}
            onClick={() => setIndex(slideIndex)}
          >
            <div
              aria-hidden="true"
              className="overflow-hidden bg-white text-neutral-900"
              style={{ aspectRatio: aspect }}
            >
              {renderSlide(slideIndex, true, 1)}
            </div>
            <span className="block truncate px-1 py-0.5">
              {slideIndex + 1}. {slide.hidden ? "(Hidden) " : ""}
              {slide.name}
            </span>
          </button>
        ))}
      </nav>
      {selected.text && (
        <details className="max-h-32 shrink-0 overflow-auto border-t px-3 py-1 text-xs">
          <summary className="cursor-pointer">Slide text</summary>
          <p className="whitespace-pre-wrap select-text">{selected.text}</p>
        </details>
      )}
      {selected.notes && (
        <details className="shrink-0 border-t bg-background px-3 py-2 text-xs">
          <summary className="cursor-pointer font-medium">Speaker notes</summary>
          <p className="mt-2 max-h-28 overflow-auto whitespace-pre-wrap text-muted-foreground">
            {selected.notes}
          </p>
        </details>
      )}
      <Dialog open={fullscreen} onOpenChange={setFullscreen}>
        <DialogContent
          aria-describedby={undefined}
          className="flex h-[94dvh] max-w-[96vw] flex-col gap-0 overflow-hidden p-0"
          onKeyDown={navigate}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            fullscreenButton.current?.querySelector<HTMLButtonElement>('[aria-label="Fullscreen"]')?.focus()
          }}
        >
          <DialogTitle className="sr-only">{name}</DialogTitle>
          <ViewerSubheader
            className="min-h-12 pr-12"
            left={navigation}
            right={<OfficeZoom zoom={zoom} setZoom={setZoom} />}
          />
          <SlideViewport aspect={aspect} zoom={zoom}>
            {fullscreen && renderSlide(index, false, zoom)}
          </SlideViewport>
        </DialogContent>
      </Dialog>
    </div>
  )
}
