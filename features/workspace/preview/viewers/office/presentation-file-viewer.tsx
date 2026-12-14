"use client"

import { useEffect, useRef, useState } from "react"
import { ViewerError, ViewerLoading } from "../../viewer-chrome"
import { OfficeFile, OfficeSlides, type OfficeViewerProps } from "./office-viewer-chrome"
import { rasterize } from "../../runtime/preview-utils"
import { createWorkerClient } from "../../runtime/office/worker-rpc"
import type { SlideMethods, SlideSummary } from "../../runtime/office/presentation.worker"
type Presentation = {
  slides: readonly SlideSummary[]
  engine: ReturnType<typeof createWorkerClient<SlideMethods>>
}
function Deck({
  bytes,
  onError,
  ...props
}: OfficeViewerProps & { bytes: ArrayBuffer; onError: (error: unknown) => void }) {
  const [presentation, setPresentation] = useState<Presentation>()
  useEffect(() => {
    const engine = createWorkerClient<SlideMethods>(
      new Worker(new URL("../../runtime/office/presentation.worker.ts", import.meta.url))
    )
    const ctrl = new AbortController()
    const buffer = bytes.slice(0)
    void engine
      .call("open", { bytes: buffer }, { signal: ctrl.signal, transfer: [buffer] })
      .then((slides) => {
        if (!ctrl.signal.aborted) setPresentation({ slides, engine })
      })
      .catch((error) => {
        if (!ctrl.signal.aborted) onError(error)
      })
    return () => {
      ctrl.abort()
      engine.close()
    }
  }, [bytes, onError])
  if (!presentation) return <ViewerLoading />
  const first = presentation.slides[0]
  return (
    <OfficeSlides
      {...props}
      slides={presentation.slides}
      aspect={first?.width && first.height ? first.width / first.height : 16 / 9}
      renderSlide={(index, thumbnail, zoom) => (
        <PaintedSlide key={index + "-" + zoom} {...{ presentation, index, thumbnail, zoom }} />
      )}
    />
  )
}
function PaintedSlide({
  presentation,
  index,
  thumbnail,
  zoom,
}: {
  presentation: Presentation
  index: number
  thumbnail: boolean
  zoom: number
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  const [visible, setVisible] = useState(!thumbnail)
  const [error, setError] = useState(false)
  useEffect(() => {
    const canvas = ref.current
    if (visible || !canvas) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setVisible(true)
    })
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [visible])

  useEffect(() => {
    const canvas = ref.current
    if (!visible || !canvas) return
    const ctrl = new AbortController()
    const slide = presentation.slides[index]
    const density = thumbnail ? 192 / Math.max(slide.width, slide.height) : window.devicePixelRatio * zoom
    async function draw(surface: HTMLCanvasElement, retry = false) {
      const painted = await presentation.engine.call("paint", { index, density }, { signal: ctrl.signal })
      if (painted.kind !== "painted") throw new Error("Slide unavailable")
      const { bitmap, vectors } = painted
      try {
        if (ctrl.signal.aborted) return
        surface.width = bitmap.width
        surface.height = bitmap.height
        surface.getContext("2d")?.drawImage(bitmap, 0, 0)
      } finally {
        bitmap.close()
      }
      if (!retry && vectors.length) {
        const bitmaps = await Promise.all(vectors.map(rasterize))
        if (ctrl.signal.aborted) {
          bitmaps.forEach((v) => v.bitmap?.close())
          return
        }
        await presentation.engine.call("vectors", bitmaps, {
          signal: ctrl.signal,
          transfer: bitmaps.flatMap((v) => (v.bitmap ? [v.bitmap] : [])),
        })
        await draw(surface, true)
      }
    }
    void draw(canvas).catch(() => {
      if (!ctrl.signal.aborted) setError(true)
    })
    return () => ctrl.abort()
  }, [presentation, index, thumbnail, zoom, visible])

  if (error) {
    return thumbnail ? (
      <span className="grid h-full place-items-center">Unavailable</span>
    ) : (
      <div className="flex h-full">
        <ViewerError message="This slide could not be rendered." />
      </div>
    )
  }
  return (
    <canvas
      ref={ref}
      role="img"
      aria-label={presentation.slides[index].name}
      className="block h-full w-full object-contain"
    />
  )
}

export default function PresentationFileViewer(props: OfficeViewerProps) {
  return (
    <OfficeFile {...props} kind="pptx">
      {({ bytes }, onError) => <Deck {...props} bytes={bytes} onError={onError} />}
    </OfficeFile>
  )
}
