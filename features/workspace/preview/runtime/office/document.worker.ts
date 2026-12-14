// Adapted from T3 Code (MIT) and opencode (MIT). See LICENSE.opencode.
import {
  buildResidentRegionLayoutRequest,
  getLayoutKernelInputs,
  workerLayoutComputation,
} from "@betteroffice/docx/editor"
import { createRustMeasureSource } from "@betteroffice/docx/layout"
import {
  applyFrameDelta,
  decodeFrameDelta,
  encodeDisplayListFrameExtras,
  fontSizePxFromShorthand,
  GlyphCache,
  glyphRunRect,
  rasterizeDisplayPageToBackBuffer,
  textRunRect,
  type DisplayPage,
  type DisplayPrimitive,
  type GeoRect,
  type GlyphRunPrimitive,
  type ImageResolver,
  type RetainedFrame,
  type TextRunPrimitive,
} from "@betteroffice/docx/layout/render"
import {
  createYrsPositionProjection,
  createYrsSession,
  type YrsMediaSource,
  type YrsPositionProjection,
} from "@betteroffice/docx/yrs"
import {
  maxImageSide,
  officeImageBitmap,
  PreviewError,
  WORD_LAYER_FONT,
  WORD_LINE_HEIGHT,
  wordLink,
  type VectorBitmap,
  type VectorRequest,
  type WordLink,
} from "../preview-utils"
import { loadFace, sheetFace, wordFonts } from "./office-fonts"
import { serveWorker, Transfer, type Method } from "./worker-rpc"

/**
 * One transparent piece of the text layer, in units that scale with the page: positions are fractions of the page and
 * lengths are ems of `size`, so the layer follows any page width without being rebuilt.
 */
export type WordSpan = {
  readonly text: string
  /** Left and top edges, as fractions of the page's width and height. */
  readonly left: number
  readonly top: number
  /** The font size, as a fraction of the page's width. */
  readonly size: number
  /** Stretches the layer font's natural width to the painted glyphs' width, about the left edge. */
  readonly transform: string
  readonly dir: "ltr" | "rtl"
  readonly link: WordLink | undefined
  readonly title: string | undefined
  /**
   * What separates it from the next span in copied text: a line break between paragraphs, table cells and regions, a
   * tab across a gap with no painted space, such as a tab stop or after a list number.
   */
  readonly after: "br" | "tab" | undefined
}

/** What the page column needs to lay a page out before its content is built. */
export type WordPageSize = {
  readonly width: number
  readonly height: number
  readonly background: string | undefined
}

/** One step of the rest of the layout. */
export type WordLayoutStep =
  /** More of the document is left to lay out. */
  | { readonly done: false }
  /**
   * The whole document is laid out. `kept` tells, per page, whether the page is the one shown so far, so its row and
   * bitmap can stay; a page the full layout changed paints again.
   */
  | {
      readonly done: true
      readonly pages: readonly WordPageSize[]
      readonly kept: readonly boolean[]
    }

/** The document worker's methods. Every method but `open` needs a document `open` opened. */
export type WordMethods = {
  /** Opens the file's bytes and lays out its first pages; the reply lists them and whether more follow. */
  readonly open: Method<
    { readonly bytes: ArrayBuffer },
    { readonly pages: readonly WordPageSize[]; readonly loading: boolean }
  >
  /** Lays out a short step more of the document. */
  readonly layout: Method<undefined, WordLayoutStep>
  /**
   * Paints a page at `scale` page pixels per CSS pixel times `ratio` device pixels per CSS pixel. `vectors` lists the
   * SVG pictures it drew without, or too coarse: paint again once the worker has them.
   */
  readonly paint: Method<
    { readonly index: number; readonly scale: number; readonly ratio: number },
    { readonly bitmap: ImageBitmap; readonly vectors: readonly VectorRequest[] } | undefined
  >
  /** Hands over SVG pictures rasterized for `VectorRequest`s. */
  readonly vectors: Method<readonly VectorBitmap[], undefined>
  /** Builds a page's content ahead of its paint. */
  readonly build: Method<{ readonly index: number }, undefined>
  /** A page's text layer. */
  readonly text: Method<{ readonly index: number }, readonly WordSpan[]>
  /** Where a bookmark sits in the pages laid out so far: its page and the height on it, in page pixels. */
  readonly bookmark: Method<
    { readonly name: string },
    { readonly index: number; readonly y: number } | undefined
  >
}

/**
 * The page as the canvas paints it. The engine sets each glyph no bundled face has, such as Thai or Devanagari ones and
 * emoji, as a run of its own, which the canvas draws with the system's fonts. Neighbouring runs join here, so the
 * canvas shapes their text whole and marks join their letters. A run wider than the room the engine left it shrinks
 * into that room, rather than over the text after it.
 */
function withWholeMissingGlyphs(page: DisplayPage, measure: OffscreenCanvasRenderingContext2D): DisplayPage {
  const regions = [
    page.primitives,
    page.header?.primitives,
    page.footer?.primitives,
    ...(page.noteAreas ?? []).map((area) => area.primitives),
  ]

  if (!regions.some((primitives) => primitives?.some(missing))) return page

  const join = (primitives: readonly DisplayPrimitive[]) =>
    primitives
      .reduce<DisplayPrimitive[]>((joined, primitive) => {
        const previous = joined.at(-1)

        if (
          missing(previous) &&
          (missing(primitive) || glyphJoins(previous, primitive)) &&
          continues(previous, primitive)
        )
          joined[joined.length - 1] = {
            ...previous,
            text: previous.text + primitive.text,
            glyphs: [...previous.glyphs, ...shifted(primitive.glyphs, previous.text)],
            ...(primitive.docEnd === undefined ? {} : { docEnd: primitive.docEnd }),
          }
        else joined.push(primitive)

        return joined
      }, [])
      .map((primitive) => (missing(primitive) ? fitted(primitive, measure) : primitive))

  // Watermark primitives lead the body and count apart, so they join apart.
  const marks = join(page.primitives.slice(0, page.watermarkPrimitiveCount ?? 0))

  return {
    ...page,
    primitives: [...marks, ...join(page.primitives.slice(page.watermarkPrimitiveCount ?? 0))],
    ...(page.watermarkPrimitiveCount === undefined ? {} : { watermarkPrimitiveCount: marks.length }),
    ...(page.header ? { header: { ...page.header, primitives: join(page.header.primitives) } } : {}),
    ...(page.footer ? { footer: { ...page.footer, primitives: join(page.footer.primitives) } } : {}),
    ...(page.noteAreas
      ? {
          noteAreas: page.noteAreas.map((area) =>
            area.primitives ? { ...area, primitives: join(area.primitives) } : area
          ),
        }
      : {}),
  }
}

function missing(primitive: DisplayPrimitive | undefined): primitive is GlyphRunPrimitive {
  return primitive?.kind === "glyphRun" && !primitive.rtl && primitive.glyphs.some((glyph) => !glyph.id)
}

/**
 * The engine sets zero-width joiners and variation selectors apart from the emoji or conjunct they belong to, and an
 * emoji half after a joiner too when a bundled face has it, as with ♀ and ♂. They join whatever their face.
 */
function glyphJoins(previous: GlyphRunPrimitive, next: DisplayPrimitive): next is GlyphRunPrimitive {
  return (
    next.kind === "glyphRun" &&
    !next.rtl &&
    (/^[\u200D\uFE0E\uFE0F]+$/u.test(next.text) ||
      (previous.text.endsWith("\u200D") && /^\p{Extended_Pictographic}[\uFE0E\uFE0F]?$/u.test(next.text)))
  )
}

/** Neighbours in the document on one baseline whose runs differ only in their text and where it sits. */
function continues(previous: GlyphRunPrimitive, next: GlyphRunPrimitive) {
  return (
    previous.docEnd !== undefined &&
    previous.docEnd === next.docStart &&
    previous.glyphs[0]?.y === next.glyphs[0]?.y &&
    (glyphJoins(previous, next) || style(previous) === style(next))
  )
}

function style(run: GlyphRunPrimitive) {
  return JSON.stringify({
    ...run,
    text: undefined,
    glyphs: undefined,
    docStart: undefined,
    docEnd: undefined,
    logicalOrder: undefined,
  })
}

/** Glyphs whose clusters, UTF-8 offsets into their run's text, now follow `before`. */
function shifted(glyphs: GlyphRunPrimitive["glyphs"], before: string) {
  const offset = new TextEncoder().encode(before).length

  return glyphs.map((glyph) => ({ ...glyph, cluster: glyph.cluster + offset }))
}

function fitted(run: GlyphRunPrimitive, measure: OffscreenCanvasRenderingContext2D) {
  const first = run.glyphs[0]
  const last = run.glyphs.at(-1)

  if (!first || !last) return run

  const room = last.x + (last.advance ?? 0) - first.x
  const font = run.fallbackFont ?? `${run.size}px sans-serif`

  measure.font = font

  const width = measure.measureText(run.text).width

  if (width <= room || room <= 0) return run

  // Smaller rather than narrower, so emoji keep their shape.
  return {
    ...run,
    fallbackFont: font.replace(/(\d+(?:\.\d+)?)px/u, (_, size) => `${(Number(size) * room) / width}px`),
  }
}

/** An embedded image's source, which names a part of the package the session reads. */
const mediaToken = /^media:(0|[1-9]\d*)$/u

/** How many bytes of decoded images stay for repaints; the least recently drawn go first past it. */
const budget = 256 * 1024 * 1024

type Size = { readonly width: number; readonly height: number }

type Decoded = {
  image: Promise<CanvasImageSource | null>
  /** The decoded image once it is one; the shared placeholder is never closed. */
  bitmap: ImageBitmap | undefined
  /** An SVG picture, which the window rasterizes into `bitmap`; `failed` once it could not. */
  vector: { readonly blob: Blob; failed: boolean } | undefined
}

/**
 * Resolves the display list's images in a worker: `media:{n}` sources decode from the session's bytes, `data:` and
 * `blob:` ones in place, and nothing else, so painting never makes a request. Undecodable parts paint a grey box. SVG
 * pictures, which the engine converts WMF and EMF ones to, need the window: `vectors` lists them, `provide` takes them.
 */
function createBitmapImageResolver(media: (token: string) => YrsMediaSource | null) {
  const cache = new Map<string, Decoded>()
  const placeholder = greyBox()
  // The SVG pictures the paint since the last `vectors` drew.
  const drawn = new Set<string>()

  const decode = (source: string, entry: Decoded): Promise<CanvasImageSource | null> => {
    const token = mediaToken.test(source)
    const found = token ? media(source) : undefined

    if (token && !found) return Promise.resolve(placeholder)

    const blob = found
      ? Promise.resolve(new Blob([new Uint8Array(found.bytes)], { type: found.mimeType }))
      : fetch(source).then((response) => response.blob())

    return blob.then((decoded) => {
      if (decoded.type === "image/svg+xml") {
        entry.vector = { blob: decoded, failed: false }

        return null
      }

      return officeImageBitmap(decoded).then(
        (bitmap): CanvasImageSource => bitmap,
        () => (token ? placeholder : null)
      )
    })
  }

  const resolve: ImageResolver = (source) => {
    if (!mediaToken.test(source) && !source.startsWith("blob:") && !source.startsWith("data:")) return null

    const cached = cache.get(source)

    if (cached) {
      // Map order is drawing order: the least recently drawn come first.
      cache.delete(source)
      cache.set(source, cached)

      if (cached.vector) drawn.add(source)

      return cached.vector
        ? Promise.resolve(cached.bitmap ?? (cached.vector.failed ? placeholder : null))
        : cached.image
    }

    const entry: Decoded = { image: Promise.resolve(null), bitmap: undefined, vector: undefined }

    entry.image = decode(source, entry).then((decoded) => {
      if (decoded instanceof ImageBitmap) entry.bitmap = decoded

      if (entry.vector) drawn.add(source)

      return decoded
    })
    cache.set(source, entry)

    return entry.image
  }

  return {
    resolve,
    /**
     * The SVG pictures the paints since the last call drew without a bitmap, or with one smaller than `sizes` asks, at
     * the size to rasterize them; a picture absent from `sizes` rasterizes at its own size.
     */
    vectors(sizes: ReadonlyMap<string, Size>): VectorRequest[] {
      const requests = [...drawn].flatMap((source) => {
        const entry = cache.get(source)
        const size = sizes.get(source)

        if (!entry?.vector || entry.vector.failed) return []

        if (entry.bitmap && (!size || covers(entry.bitmap, size))) return []

        return [{ asset: source, blob: entry.vector.blob, size }]
      })

      drawn.clear()

      return requests
    },
    /** Keeps the window's rasterized SVG pictures in place of coarser ones. */
    provide(bitmaps: readonly VectorBitmap[]) {
      for (const { asset, bitmap } of bitmaps) {
        const entry = cache.get(asset)

        if (!entry?.vector || (bitmap && entry.bitmap && covers(entry.bitmap, bitmap))) {
          bitmap?.close()
          continue
        }

        if (!bitmap) {
          entry.vector.failed = !entry.bitmap
          continue
        }

        entry.bitmap?.close()
        entry.bitmap = bitmap
      }
    },
    /** Closes the least recently drawn images past the budget. Call it between paints, never during one. */
    trim() {
      const size = (entry: Decoded) => (entry.bitmap ? entry.bitmap.width * entry.bitmap.height * 4 : 0)

      ;[...cache].reduce(
        (total, [source, entry]) => {
          if (total <= budget || !entry.bitmap) return total

          const freed = size(entry)

          entry.bitmap.close()
          cache.delete(source)

          return total - freed
        },
        [...cache.values()].reduce((total, entry) => total + size(entry), 0)
      )
    },
  }
}

function covers(bitmap: Size, size: Size) {
  return bitmap.width >= size.width && bitmap.height >= size.height
}

/** The grey box a missing image paints: one pixel the painter stretches over the image's place. */
function greyBox() {
  const canvas = new OffscreenCanvas(1, 1)
  const context = canvas.getContext("2d")

  if (!context) return null

  context.fillStyle = "#e6e6e6"
  context.fillRect(0, 0, 1, 1)

  return canvas
}

/** Measures text in the layer's font. */
export type TextMeasure = {
  /** The natural width of `text` at a font size of 1. */
  readonly width: (text: string) => number
  /** The font's ascent and descent, at a font size of 1. */
  readonly ascent: number
  readonly descent: number
}

/**
 * Builds a page's text layer from its display list: its header, body, notes and footer in reading order. Each glyph
 * run's text sits over its painted glyphs, merged with its neighbours on the line while their text runs on, so
 * selection, find and screen readers see whole words and lines.
 */
function pageText(page: DisplayPage, measure: TextMeasure): WordSpan[] {
  const body = page.primitives.slice(Math.min(page.watermarkPrimitiveCount ?? 0, page.primitives.length))
  const notes = (page.noteAreas ?? []).map((area) => area.primitives ?? [])

  return [page.header?.primitives ?? [], body, ...notes, page.footer?.primitives ?? []].flatMap((region) =>
    regionText(region, page, measure)
  )
}

/**
 * The page and height of the first body text at or after a document position, such as a bookmark's: the heading a
 * table of contents entry points to. Undefined when no text follows it. A page whose content is not built yet is
 * built through `build` only when its body reaches the position.
 */
function positionTarget(
  pages: readonly DisplayPage[],
  position: number,
  build: (index: number) => DisplayPage | undefined
) {
  for (const [index, listed] of pages.entries()) {
    const page = listed.unbuilt
      ? (listed.positionSpan?.[1] ?? -1) >= position
        ? build(index)
        : undefined
      : listed
    const first = page && bodyAfter(page, position).toSorted((left, right) => left.start - right.start)[0]

    if (first) return { index, y: first.y }
  }

  return undefined
}

function bodyAfter(page: DisplayPage, position: number) {
  return page.primitives.flatMap((primitive) => {
    const piece = toPiece(primitive)

    return piece?.start !== undefined && piece.start >= position
      ? [{ start: piece.start, y: piece.rect.y }]
      : []
  })
}

type Piece = {
  readonly text: string
  readonly rect: GeoRect
  readonly baseline: number
  readonly size: number
  readonly dir: "ltr" | "rtl"
  readonly href: string | undefined
  readonly title: string | undefined
  readonly rotation: number
  readonly line: string
  /** A list item's number or bullet, which Word follows with a tab. */
  readonly marker: boolean
  readonly start: number | undefined
  readonly end: number | undefined
  readonly order: number | undefined
}

function regionText(
  primitives: readonly DisplayPrimitive[],
  page: DisplayPage,
  measure: TextMeasure
): WordSpan[] {
  const lines = primitives
    .flatMap((primitive) => {
      const piece = toPiece(primitive)

      return piece ? [piece] : []
    })
    .reduce<Piece[][]>((groups, piece) => {
      const line = groups.at(-1)
      const first = line?.[0]

      if (
        line &&
        first &&
        first.line === piece.line &&
        Math.abs(first.baseline - piece.baseline) < first.size * 0.6
      ) {
        line.push(piece)

        return groups
      }

      groups.push([piece])

      return groups
    }, [])
    .map((line) => mergeLine(logical(line)))

  return lines.flatMap((line, index) => {
    const next = lines[index + 1]?.[0]
    const last = line.at(-1)
    // A line that wraps inside its paragraph runs on into the next: copied text joins them as one paragraph.
    const wraps = !!next && last?.end !== undefined && next.start === last.end

    return line.map((piece, at) => {
      const following = line[at + 1]

      if (!following) return toSpan(piece, page, measure, wraps ? undefined : "br")

      return toSpan(piece, page, measure, separated(piece, following) ? "tab" : undefined)
    })
  })
}

/** Neighbours on a line with a gap between them and no space on either side of it read as separate words. */
function separated(previous: Piece, next: Piece) {
  if (/\s$/u.test(previous.text) || /^\s/u.test(next.text)) return false

  // A number's painted width runs up to its text, over the tab between them.
  if (previous.marker) return true

  const gap = Math.max(
    next.rect.x - (previous.rect.x + previous.rect.w),
    previous.rect.x - (next.rect.x + next.rect.w)
  )

  return gap > next.size * 0.35
}

function toPiece(primitive: DisplayPrimitive): Piece | undefined {
  if (primitive.kind === "glyphRun") return glyphPiece(primitive)

  if (primitive.kind === "text") return textPiece(primitive)

  return undefined
}

function glyphPiece(primitive: GlyphRunPrimitive): Piece | undefined {
  if (!primitive.text || primitive.glyphs.length === 0 || primitive.decorative) return undefined

  // Marks sit off the baseline with no advance; the first glyph that advances sits on it.
  const base = primitive.glyphs.find((glyph) => glyph.advance) ?? primitive.glyphs[0]

  return {
    ...common(primitive),
    text: primitive.text,
    rect: glyphRunRect(primitive),
    baseline: base?.y ?? 0,
    size: primitive.size,
  }
}

function textPiece(primitive: TextRunPrimitive): Piece | undefined {
  if (!primitive.text || primitive.decorative) return undefined

  return {
    ...common(primitive),
    text: primitive.text,
    rect: textRunRect(primitive),
    baseline: primitive.baselineY,
    size: fontSizePxFromShorthand(primitive.font),
  }
}

function common(primitive: GlyphRunPrimitive | TextRunPrimitive) {
  const link = wordLink(primitive.href)

  return {
    dir: primitive.rtl || (primitive.bidiLevel ?? 0) % 2 === 1 ? ("rtl" as const) : ("ltr" as const),
    href: link ? primitive.href : undefined,
    title: primitive.linkTitle ?? primitive.tooltip ?? (link?.kind === "external" ? link.url : undefined),
    rotation: primitive.rotationDeg ?? 0,
    line: `${primitive.blockKey ?? ""}|${primitive.lineIndex ?? ""}|${primitive.cell?.cellId ?? `${primitive.cell?.row ?? ""},${primitive.cell?.col ?? ""}`}`,
    marker: primitive.listMarker ?? false,
    start: primitive.docStart,
    end: primitive.docEnd,
    order: primitive.logicalOrder,
  }
}

/** A line paints right-to-left runs in visual order; document positions restore the order they are read in. */
function logical(line: Piece[]) {
  if (line.every((piece) => piece.start !== undefined))
    return line.toSorted((left, right) => (left.start ?? 0) - (right.start ?? 0))

  // Runs with no document positions, such as a text box's, still carry their reading order.
  if (line.every((piece) => piece.order !== undefined))
    return line.toSorted((left, right) => (left.order ?? 0) - (right.order ?? 0))

  return line
}

/**
 * Joins pieces whose text runs on: same link, direction and size, next in the document and touching on the page. A wide
 * gap, such as a tab or a justified space, starts a new span, so each span's text stays close to its glyphs.
 */
function mergeLine(line: Piece[]) {
  return line.reduce<Piece[]>((merged, piece) => {
    const previous = merged.at(-1)

    if (!previous || !joins(previous, piece)) {
      merged.push(piece)

      return merged
    }

    const left = Math.min(previous.rect.x, piece.rect.x)
    const right = Math.max(previous.rect.x + previous.rect.w, piece.rect.x + piece.rect.w)

    merged[merged.length - 1] = {
      ...previous,
      text: previous.text + piece.text,
      rect: { ...previous.rect, x: left, w: right - left },
      end: piece.end,
    }

    return merged
  }, [])
}

function joins(previous: Piece, piece: Piece) {
  if (previous.marker || piece.marker) return false

  if (previous.href !== piece.href || previous.dir !== piece.dir || previous.title !== piece.title)
    return false

  if (previous.rotation !== 0 || piece.rotation !== 0 || Math.abs(previous.size - piece.size) > 0.01)
    return false

  if (previous.end === undefined || previous.end !== piece.start) return false

  const gap =
    piece.dir === "rtl"
      ? previous.rect.x - (piece.rect.x + piece.rect.w)
      : piece.rect.x - (previous.rect.x + previous.rect.w)

  return Math.abs(gap) < piece.size * 0.35
}

function toSpan(piece: Piece, page: DisplayPage, measure: TextMeasure, after: WordSpan["after"]): WordSpan {
  const natural = measure.width(piece.text)
  const stretch = natural > 0 && piece.rect.w > 0 ? piece.rect.w / (natural * piece.size) : 1
  // The line box puts the baseline this many ems below its top.
  const above = (WORD_LINE_HEIGHT + measure.ascent - measure.descent) / 2
  const top = piece.baseline - piece.size * above
  const width = piece.rect.w / piece.size
  const middle = (piece.rect.y + piece.rect.h / 2 - top) / piece.size

  // A rotated run turns about its painted box's centre; ems keep the turn in step with the page's scale.
  const rotation =
    piece.rotation === 0
      ? ""
      : `translate(${width / 2}em, ${middle}em) rotate(${piece.rotation}deg) translate(${-width / 2}em, ${-middle}em) `

  return {
    text: piece.text,
    left: piece.rect.x / page.width,
    top: top / page.height,
    size: piece.size / page.width,
    transform: `${rotation}scaleX(${stretch})`,
    dir: piece.dir,
    link: wordLink(piece.href),
    title: piece.title,
    after,
  }
}

const BUNDLED_WORD_SCRIPTS = new Set(["cjk-sc", "cjk-tc", "cjk-jp", "cjk-kr", "arabic", "hebrew"] as const)
type BundledWordScript = "cjk-sc" | "cjk-tc" | "cjk-jp" | "cjk-kr" | "arabic" | "hebrew"

function isBundledWordScript(value: string): value is BundledWordScript {
  return (BUNDLED_WORD_SCRIPTS as ReadonlySet<string>).has(value)
}

interface FontRequirement {
  key: string
  family: string
  bold: boolean
  italic: boolean
  scripts?: string[]
}

function decodeFontRequirements(raw: string): FontRequirement[] {
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed)) throw new Error("Invalid font requirements payload")
  return parsed.map((entry) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof (entry as Record<string, unknown>).key !== "string" ||
      typeof (entry as Record<string, unknown>).family !== "string" ||
      typeof (entry as Record<string, unknown>).bold !== "boolean" ||
      typeof (entry as Record<string, unknown>).italic !== "boolean"
    ) {
      throw new Error("Invalid font requirement entry")
    }
    const item = entry as FontRequirement
    return {
      key: item.key,
      family: item.family,
      bold: item.bold,
      italic: item.italic,
      ...(Array.isArray(item.scripts)
        ? { scripts: item.scripts.filter((s): s is string => typeof s === "string") }
        : {}),
    }
  })
}

/** A prefix layout's reply marks itself provisional when the document goes on past it. */
function decodeLayoutReply(raw: string): { provisional?: boolean } {
  const parsed: unknown = JSON.parse(raw)
  if (!parsed || typeof parsed !== "object") return {}
  const provisional = (parsed as Record<string, unknown>).provisional
  return typeof provisional === "boolean" ? { provisional } : {}
}

/** Pages laid out and built before the first paint; later pages are built as they near the viewport. */
const firstPages = 3

/** How long one layout step may hold back a paint that waits behind it, in milliseconds. */
const stepBudget = 24

/**
 * How many pages either side of the page painted last stay built. A built page holds about 5 MB in the engine and
 * builds again in about 100 ms. This keeps every page near the viewport, which paints a viewport ahead in both
 * directions, and lets a reader scroll back a few screens without waiting, while a long read holds at most 21 pages.
 */
const keptAround = 10

/** A value built on first use. */
type Lazy<T> = { value: T | undefined }

/**
 * Opens the document and lays out its first pages; the rest lay out a `step` at a time. `fonts` is the font set the
 * painting canvas draws text with, if it has one.
 */
async function openWordDocument(bytes: Uint8Array, fonts: FontFaceSet | undefined) {
  const session = await createYrsSession()
  const document = session.openDocx(bytes, true, { mediaTokens: true }).document
  const settings = document.package.settings

  const measure = createRustMeasureSource({
    engine: {
      registerFont: (font) => session.registerFont(font),
      registerSubstituteFont: (id, family) => session.registerSubstituteFont(id, family),
      clearFonts: () => session.clearFonts(),
    },
    bundled: wordFonts(),
  })

  measure.setCompat(settings?.compatibilityFlags)

  const request = buildResidentRegionLayoutRequest(document, 0, {
    themeColors: Object.fromEntries(
      Object.entries(document.package.theme?.colorScheme ?? {}).filter(
        (entry): entry is [string, string] => entry[1] !== undefined
      )
    ),
    defaultTabStopTwips: settings?.defaultTabStop ?? null,
    numericIds: {},
    mediaTokens: true,
  })

  const requirements = decodeFontRequirements(
    session.layoutFontRequirementsJson(JSON.stringify(request))
  ).map(({ scripts, ...requirement }) => ({
    ...requirement,
    ...(scripts ? { scripts: scripts.filter(isBundledWordScript) } : {}),
  }))

  await Promise.all([
    measure.prepareFontRequirements(requirements),
    fonts && addCanvasFaces(fonts, requirements),
  ])

  const measurement = measure.measurementConfigForRequirements(requirements)

  if (!measurement) throw new PreviewError({ code: "word-fonts-unprepared" })

  const input = JSON.stringify({ ...request, measurement })

  // Word shows resolved comments without the active highlight.
  const resolvedCommentIds = (document.package.document.comments ?? [])
    .filter((comment) => (comment.done || comment.status === "resolved") && comment.parentId === undefined)
    .map((comment) => comment.id)

  // The session keeps the layout it last ran and builds display frames from it: only the display extras go in, and a
  // binary frame comes back with the window's pages built and every other page a placeholder carrying its geometry.
  const display = (previous: RetainedFrame | null, reply: string) => {
    const layout = workerLayoutComputation(reply).layout

    session.setDisplayWindow(0, firstPages)

    const extras = encodeDisplayListFrameExtras({
      measured: [],
      options: {},
      layout,
      fontChains: measurement.fontChains,
      ...(getLayoutKernelInputs(layout)?.headersFooters
        ? { headersFooters: getLayoutKernelInputs(layout)!.headersFooters! }
        : {}),
      resolvedCommentIds,
    })

    return applyFrameDelta(
      previous,
      decodeFrameDelta(session.buildDisplayListFrame(extras, previous?.frameEpoch ?? 0))
    )
  }

  // Only as much of the body as fills the first pages; a long document goes on past it.
  const prefix = session.layoutDocumentWithRegionsPrefixRetainedJson(input, firstPages)
  const retained = { frame: display(null, prefix) }

  if (retained.frame.displayList.pages.length === 0) throw new PreviewError({ code: "word-no-pages" })

  // The region layout that finishes the document: begun on the first step, `cost` the running average milliseconds a
  // body block takes.
  const layout = { loading: decodeLayoutReply(prefix).provisional ?? false, begun: false, cost: 3 }

  // Builds a page's content when it is needed and not built, the first time or again after `release`.
  const built = (index: number) => {
    const page = retained.frame.displayList.pages[index]

    if (!page?.unbuilt) return page

    retained.frame = applyFrameDelta(
      retained.frame,
      decodeFrameDelta(session.buildDisplayPagesFrame([index], retained.frame.frameEpoch))
    )

    return retained.frame.displayList.pages[index]
  }

  // Gives back the built pages far from the page about to paint, so a long read keeps only the pages around the
  // viewport. A released page keeps its geometry and document positions, which bookmarks search, and builds again
  // when it is needed.
  const release = (painted: number) => {
    // The engine releases pages of the whole document's layout only, and few pages show before it.
    if (layout.loading) return

    const far = retained.frame.displayList.pages.flatMap((page, index) =>
      !page.unbuilt && Math.abs(painted - index) > keptAround ? [index] : []
    )

    if (far.length === 0) return

    const frame = session.releaseDisplayPagesFrame(far, retained.frame.frameEpoch)

    // A superseded release changes nothing; the next one tries again.
    if (frame) retained.frame = applyFrameDelta(retained.frame, decodeFrameDelta(frame))
  }

  // The whole document's layout replaces the prefix's frame.
  const complete = (reply: string) => {
    const before = retained.frame.displayList.pages

    retained.frame = display(retained.frame, reply)
    layout.loading = false

    const pages = retained.frame.displayList.pages

    return {
      done: true as const,
      pages: pages.map(pageSize),
      kept: pages.map((page, index) => {
        const was = before[index]

        return was === page || (!!was?.unbuilt && !!page.unbuilt)
      }),
    }
  }

  const glyphCache = new GlyphCache({
    // The engine sets glyphs no bundled face has, such as Thai ones or emoji, as missing glyphs, which outline as empty
    // boxes. A run whose outlines fail paints whole with the canvas's fonts instead, which the system's cover.
    provider: (font, glyph) => {
      if (glyph === 0) throw new Error("No bundled face has this glyph")

      return session.outlineGlyphJson(font, glyph)
    },
  })
  const images = createBitmapImageResolver((token) => session.mediaSource(token))
  const surface = new OffscreenCanvas(1, 1)
  const fitting = new OffscreenCanvas(1, 1).getContext("2d")
  const painted = new WeakMap<DisplayPage, DisplayPage>()
  const textMeasure = layerMeasure()
  const texts = new WeakMap<DisplayPage, readonly WordSpan[]>()
  // Built on the first followed bookmark: most documents are read without one.
  const projection: Lazy<YrsPositionProjection | null> = { value: undefined }

  return {
    pages: () => retained.frame.displayList.pages,
    loading: () => layout.loading,
    built,
    /**
     * Lays out about `stepBudget` milliseconds more of the body. Blocks vary widely, and sizing a step by the last one
     * alone overshoots after a run of cheap blocks.
     */
    step: () => {
      if (!layout.loading) {
        const pages = retained.frame.displayList.pages

        return { done: true as const, pages: pages.map(pageSize), kept: pages.map(() => true) }
      }

      if (!layout.begun) {
        layout.begun = true

        const begun = session.beginRegionLayout(input)

        return begun.layoutJson === undefined ? { done: false as const } : complete(begun.layoutJson)
      }

      const blocks = Math.min(8192, Math.max(1, Math.round(stepBudget / layout.cost)))
      const started = performance.now()
      const progress = session.resumeRegionLayout(blocks)

      layout.cost = layout.cost * 0.7 + ((performance.now() - started) / blocks) * 0.3

      return progress.layoutJson === undefined ? { done: false as const } : complete(progress.layoutJson)
    },
    paint: async (index: number, scale: number, ratio: number, signal: AbortSignal) => {
      // A page that scrolled away before its paint began, or while it rasterized, needs no bitmap.
      if (signal.aborted) return undefined

      // Released first, so the page builds in the memory they free.
      release(index)

      const page = built(index)

      if (!page) return undefined

      const paintable = painted.get(page) ?? (fitting ? withWholeMissingGlyphs(page, fitting) : page)

      painted.set(page, paintable)

      // The window drew image elements, which shrink smoothly at the default quality; a bitmap needs medium quality to
      // look the same. Sizing the surface first keeps the setting: the painter resizes it, which resets the context,
      // only when its size differs.
      const context = surface.getContext("2d")
      const width = Math.ceil(page.width * ratio * scale)
      const height = Math.ceil(page.height * ratio * scale)

      if (surface.width !== width) surface.width = width

      if (surface.height !== height) surface.height = height

      if (context) context.imageSmoothingQuality = "medium"

      await rasterizeDisplayPageToBackBuffer(
        surface,
        paintable,
        { glyphCache, resolveImage: images.resolve },
        ratio,
        scale
      )

      const vectors = images.vectors(pictureSizes(paintable, ratio * scale))

      images.trim()

      if (signal.aborted) return undefined

      return { bitmap: surface.transferToImageBitmap(), vectors }
    },
    vectors: (bitmaps: readonly VectorBitmap[]) => images.provide(bitmaps),
    text: (index: number) => {
      const page = built(index)

      if (!page || !textMeasure) return []

      const cached = texts.get(page)

      if (cached) return cached

      const spans = pageText(page, textMeasure)

      texts.set(page, spans)

      return spans
    },
    target: (name: string) => {
      projection.value ??= createYrsPositionProjection(session, "body")

      const position = projection.value?.bookmarkPosition(name) ?? undefined

      if (position !== undefined) return positionTarget(retained.frame.displayList.pages, position, built)

      // Word's reserved bookmark for the start of the document.
      return name === "_top" ? { index: 0, y: 0 } : undefined
    },
  }
}

/**
 * The canvas draws list numbers, and runs no bundled face has glyphs for, with its own fonts, by their Word family.
 * Adding the document's faces under those names draws them like the rest of its text. A family the app ships no face
 * for stays with the system's, and CJK faces, tens of megabytes each, are not held twice.
 */
async function addCanvasFaces(
  fonts: FontFaceSet,
  requirements: readonly { family: string; bold: boolean; italic: boolean }[]
) {
  const faces = new Map<string, Promise<FontFace>>()

  for (const { family, bold, italic } of requirements) {
    const face = sheetFace(family, bold, italic)

    if (!face || face.script?.startsWith("cjk-")) continue

    const key = `${family}\u0000${face.weight}\u0000${face.style}`

    if (faces.has(key)) continue

    // A family without the requested style gets the face it has, which the browser then slants or emboldens.
    faces.set(
      key,
      loadFace(face).then((source) =>
        new FontFace(family, source, {
          weight: face.weight === 700 ? "700" : "400",
          style: face.style === "italic" ? "italic" : "normal",
        }).load()
      )
    )
  }

  await Promise.all(
    [...faces.values()].map((face) => face.then((loaded) => void fonts.add(loaded)).catch(() => undefined))
  )
}

/** Each picture's drawn size on a page in device pixels at `density`, up to `maxImageSide`. */
function pictureSizes(page: DisplayPage, density: number) {
  const sizes = new Map<string, { width: number; height: number }>()
  const primitives = [
    ...page.primitives,
    ...(page.header?.primitives ?? []),
    ...(page.footer?.primitives ?? []),
    ...(page.noteAreas ?? []).flatMap((area) => area.primitives ?? []),
  ]

  for (const primitive of primitives) {
    if (primitive.kind !== "image") continue

    const width = (primitive.contentFrame?.w ?? primitive.w) * density
    const height = (primitive.contentFrame?.h ?? primitive.h) * density
    const shrink = Math.min(1, maxImageSide / Math.max(width, height))
    const previous = sizes.get(primitive.relId)

    sizes.set(primitive.relId, {
      width: Math.max(previous?.width ?? 1, Math.round(width * shrink)),
      height: Math.max(previous?.height ?? 1, Math.round(height * shrink)),
    })
  }

  return sizes
}

export function pageSize(page: DisplayPage): WordPageSize {
  return { width: page.width, height: page.height, background: page.background }
}

/** Measures the text layer's font with a detached canvas; undefined where the worker offers no 2D context. */
function layerMeasure(): TextMeasure | undefined {
  const context = new OffscreenCanvas(1, 1).getContext("2d")

  if (!context) return undefined

  // Measured large and scaled down, so rounding stays well below a pixel at any zoom.
  const size = 100

  context.font = `${size}px ${WORD_LAYER_FONT}`

  const metrics = context.measureText("Hg")

  return {
    width: (text) => context.measureText(text).width / size,
    ascent: metrics.fontBoundingBoxAscent / size,
    descent: metrics.fontBoundingBoxDescent / size,
  }
}

/** The document this worker opened, once it has. */
const opened: { value: Awaited<ReturnType<typeof openWordDocument>> | undefined } = {
  value: undefined,
}

serveWorker<WordMethods>({
  open: async (input) => {
    if (opened.value) throw new Error("The worker already holds a document")

    // SAFETY: a worker's global scope is a FontFaceSource, whose `fonts` is a FontFaceSet (CSS Font Loading, exposed to
    // workers). The window's types declare it on documents only. Without one, the canvas keeps the system's fonts.
    const fonts = "fonts" in self ? (self.fonts as FontFaceSet) : undefined
    const loaded = await openWordDocument(new Uint8Array(input.bytes), fonts)

    opened.value = loaded

    return { pages: loaded.pages().map(pageSize), loading: loaded.loading() }
  },
  layout: () => required().step(),
  paint: async (input, signal) => {
    const painted = await required().paint(input.index, input.scale, input.ratio, signal)

    return painted ? new Transfer(painted, [painted.bitmap]) : undefined
  },
  vectors: (input) => {
    required().vectors(input)

    return undefined
  },
  build: (input) => {
    required().built(input.index)

    return undefined
  },
  text: (input) => required().text(input.index),
  bookmark: (input) => required().target(input.name),
})

function required() {
  if (!opened.value) throw new Error("The worker holds no document")

  return opened.value
}
