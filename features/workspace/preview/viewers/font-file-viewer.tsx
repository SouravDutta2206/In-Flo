"use client"

import { createPortal } from "react-dom"
import { useEffect, useId, useState } from "react"
import { formatFileSize } from "@/features/workspace/explorer/explorer-model"
import { ViewerError, ViewerLoading, ViewerSubheader } from "@/features/workspace/preview/viewer-chrome"
import { readBoundedDocument } from "../runtime/preview-utils"

export function detectFontFormatLabel(name: string): string {
  switch (name.slice(name.lastIndexOf(".") + 1).toLowerCase()) {
    case "ttf":
      return "TrueType (TTF)"
    case "otf":
      return "OpenType (OTF)"
    case "woff":
      return "WOFF"
    case "woff2":
      return "WOFF2"
    case "ttc":
      return "TrueType Collection (TTC)"
    case "otc":
      return "OpenType Collection (OTC)"
    default:
      return "Font"
  }
}

const FONT_SIZE_LIMIT = 10 * 1024 * 1024
const DEFAULT_SAMPLE = "The quick brown fox jumps over the lazy dog."
const WATERFALL_SIZES = [12, 16, 24, 36, 48, 64]
const CHARACTERS = Array.from(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789" +
    "!?\"'.,:;…()[]{}-–—_/\\@#$%&*+=<>^~|€£¥©®™"
)

interface FontFileViewerProps {
  src: string
  name: string
  size?: number
  downloadUrl?: string
}

type FontState =
  { type: "loading" } | { type: "error"; message: string } | { type: "ready"; bytes: number; face: FontFace }

export function FontFileViewer(props: FontFileViewerProps) {
  return <FontPreview key={JSON.stringify([props.src, props.size])} {...props} />
}

function FontPreview({ src, name, size, downloadUrl }: FontFileViewerProps) {
  const id = useId()
  const family = `inflo-specimen-${id.replace(/[^a-zA-Z0-9_-]/g, "")}`
  const [font, setFont] = useState<FontState>({ type: "loading" })
  const [sample, setSample] = useState(DEFAULT_SAMPLE)
  const [fontSize, setFontSize] = useState(48)
  const [frame, setFrame] = useState<Document | null>(null)
  const exceedsLimit = size !== undefined && size > FONT_SIZE_LIMIT
  const limitMessage = `Font previews support files up to ${formatFileSize(FONT_SIZE_LIMIT)}.`

  useEffect(() => {
    if (exceedsLimit) return
    const controller = new AbortController()

    async function loadFont() {
      const bytes = await readBoundedDocument(src, controller.signal, FONT_SIZE_LIMIT)
      if (controller.signal.aborted) return
      if (bytes.byteLength > FONT_SIZE_LIMIT) throw new Error(limitMessage)

      const face = new FontFace(family, bytes)
      try {
        await face.load()
      } catch {
        throw new Error("The browser could not read this font file.")
      }
      if (controller.signal.aborted) return

      setFont({ type: "ready", bytes: bytes.byteLength, face })
    }

    void loadFont().catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setFont({
          type: "error",
          message: error instanceof Error ? error.message : "Could not load this font.",
        })
      }
    })

    return () => {
      controller.abort()
    }
  }, [exceedsLimit, family, limitMessage, src])

  useEffect(() => {
    if (!frame || font.type !== "ready") return
    frame.fonts.add(font.face)
    return () => {
      frame.fonts.delete(font.face)
    }
  }, [frame, font])
  if (exceedsLimit || font.type === "error") {
    return (
      <ViewerError
        title="Unable to preview this font"
        message={font.type === "error" ? font.message : limitMessage}
        downloadUrl={downloadUrl}
        fileName={name}
      />
    )
  }
  if (font.type === "loading") return <ViewerLoading label="Loading font…" />

  const fontFamily = `"${family}", sans-serif`
  const sliderId = `${id}-size`
  const sampleId = `${id}-sample`

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <ViewerSubheader
        left={
          <>
            <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground">
              {detectFontFormatLabel(name)}
            </span>
            <span className="shrink-0 tabular-nums">{formatFileSize(font.bytes)}</span>
          </>
        }
        right={
          <div className="flex items-center gap-2">
            <label htmlFor={sliderId}>Size</label>
            <input
              id={sliderId}
              type="range"
              min={12}
              max={96}
              value={fontSize}
              aria-valuetext={`${fontSize} pixels`}
              onChange={(event) => setFontSize(Number(event.target.value))}
              className="w-24 accent-primary"
            />
            <output htmlFor={sliderId} className="w-10 text-right font-mono tabular-nums text-foreground">
              {fontSize}px
            </output>
          </div>
        }
      />
      <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
        <section className="space-y-2">
          <label htmlFor={sampleId} className="block text-xs font-medium">
            Sample text
          </label>
          <input
            id={sampleId}
            type="text"
            value={sample}
            placeholder={DEFAULT_SAMPLE}
            onChange={(event) => setSample(event.target.value)}
            className="w-full rounded border border-border/70 bg-background px-2.5 py-1.5 text-sm outline-none focus:ring-1 focus:ring-ring"
          />
        </section>
        <iframe
          sandbox="allow-same-origin"
          title="Font specimen"
          className="h-full w-full border-0"
          srcDoc={
            "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\"><style>body{margin:0;font:13px system-ui}p{margin:.4em 0;overflow-wrap:anywhere}h3{font-size:13px;margin-top:2em}span{padding:.4em;display:inline-block;font-size:1.5em}</style><body></body>"
          }
          onLoad={(e) => {
            const doc = e.currentTarget.contentDocument
            if (doc) {
              doc.body.style.color = getComputedStyle(e.currentTarget).color
              setFrame(doc)
            }
          }}
        />
        {frame &&
          createPortal(
            <>
              <section>
                <p
                  className="min-h-20 whitespace-pre-wrap break-words rounded border border-border/60 bg-muted/20 p-4 leading-tight"
                  style={{ fontFamily, fontSize }}
                >
                  {sample}
                </p>
              </section>
              <section className="space-y-2">
                <h3 className="text-xs font-medium">Size waterfall</h3>
                <div className="divide-y divide-border/60 rounded border border-border/60">
                  {WATERFALL_SIZES.map((size) => (
                    <div key={size} className="flex items-baseline gap-3 px-3 py-2">
                      <span className="w-9 shrink-0 font-mono text-2xs text-muted-foreground">{size}px</span>
                      <p
                        className="min-w-0 overflow-x-auto whitespace-pre leading-tight"
                        style={{ fontFamily, fontSize: size }}
                      >
                        {sample}
                      </p>
                    </div>
                  ))}
                </div>
              </section>
              <section className="space-y-2">
                <h3 className="text-xs font-medium">Characters</h3>
                <div className="grid grid-cols-[repeat(auto-fill,minmax(2.5rem,1fr))] gap-1">
                  {CHARACTERS.map((character) => (
                    <span
                      key={character}
                      title={character}
                      className="grid min-h-10 place-items-center rounded border border-border/60 bg-muted/20 text-2xl"
                      style={{ fontFamily }}
                    >
                      {character}
                    </span>
                  ))}
                </div>
              </section>
            </>,
            frame.body
          )}
      </div>
    </div>
  )
}

export default FontFileViewer
