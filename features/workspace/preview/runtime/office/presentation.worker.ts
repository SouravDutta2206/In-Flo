// Adapted from T3 Code (MIT) and opencode (MIT). See LICENSE.opencode.
import {
  initWasm,
  inspectPresentation,
  needsElementDecode,
  openPresentation,
  paintSlide,
  presentationImageBlob,
  type DeckSnapshot,
  type PresentationHandle,
  type SlideDisplayList,
  type SlidePrimitive,
} from "@betteroffice/pptx"
import {
  maxImageSide,
  officeImageBitmap,
  PreviewError,
  type VectorBitmap,
  type VectorRequest,
} from "../preview-utils"
import { slideFonts } from "./office-fonts"
import { serveWorker, Transfer, type Method } from "./worker-rpc"

/** What the window shows of one slide besides its bitmap. */
export type SlideSummary = {
  /** In CSS pixels. */
  readonly width: number
  readonly height: number
  readonly name: string
  readonly text: string
  readonly hidden: boolean
  readonly notes: string | undefined
}

export type SlidePainted =
  | {
      readonly kind: "painted"
      /** The slide at the requested density, or less when that would exceed the bitmap caps. */
      readonly bitmap: ImageBitmap
      /** SVG pictures the slide drew without, or too coarse: paint again once the worker has them. */
      readonly vectors: readonly VectorRequest[]
    }
  /** The slide does not lay out, or does not paint even without shadows. */
  | { readonly kind: "failed" }
  /** The caller aborted the paint while it ran. */
  | { readonly kind: "cancelled" }

/** The PowerPoint worker's methods. */
export type SlideMethods = {
  /** Opens the deck once per worker, its fonts included. Rejects when the engine cannot read it. */
  readonly open: Method<{ readonly bytes: ArrayBuffer }, readonly SlideSummary[]>
  /** Paints one slide at `density` device pixels per CSS pixel. */
  readonly paint: Method<{ readonly index: number; readonly density: number }, SlidePainted>
  /** Hands over SVG pictures rasterized for `VectorRequest`s. */
  readonly vectors: Method<readonly VectorBitmap[], void>
}

/** A text style a deck draws with. */
export type FontStyle = { readonly bold: boolean; readonly italic: boolean }

/** A family the deck names, with the styles its text asks for. */
export type DeckFamily = { readonly name: string; readonly styles: readonly FontStyle[] }

/** The scripts the bundled Latin faces may lack, which have a bundled fallback face. */
export type FallbackScript = "hebrew" | "arabic" | "cjk-jp" | "cjk-kr" | "cjk-sc"

/** What a deck's text needs from the fonts, and which slides it hides. */
export type DeckText = {
  /** Most important first: the face registered first also draws every family the deck names but nobody found. */
  readonly families: readonly DeckFamily[]
  readonly scripts: readonly FallbackScript[]
  /** One flag per slide, in deck order. */
  readonly hidden: readonly boolean[]
}

interface InspectedRunStyle {
  readonly bold?: boolean | null
  readonly italic?: boolean | null
  readonly fontFamily?: string | null
}

interface InspectedBody {
  readonly paragraphs?: readonly {
    readonly properties?: { readonly defaultRun?: InspectedRunStyle | null } | null
    readonly runs?: readonly { readonly text: string; readonly properties?: InspectedRunStyle | null }[]
  }[]
}

interface InspectedDrawing {
  readonly text?: InspectedBody | null
  readonly children?: readonly InspectedDrawing[]
  readonly data?: {
    readonly rows?: readonly { readonly cells?: readonly { readonly text?: InspectedBody | null }[] }[]
  } | null
}

interface InspectedDeck {
  readonly slides: readonly { readonly hidden?: boolean; readonly shapes?: readonly InspectedDrawing[] }[]
  readonly layouts?: readonly { readonly shapes?: readonly InspectedDrawing[] }[]
  readonly masters?: readonly {
    readonly shapes?: readonly InspectedDrawing[]
    readonly textStyles?: Readonly<
      Record<string, readonly { readonly defaultRun?: InspectedRunStyle | null }[]>
    > | null
  }[]
  readonly themes?: readonly {
    readonly theme?: {
      readonly fontScheme?: {
        readonly majorFont?: { readonly latin?: string }
        readonly minorFont?: { readonly latin?: string }
      } | null
    } | null
  }[]
  readonly charts?: readonly { readonly chart?: unknown }[]
}

const scriptRanges: readonly (readonly [FallbackScript, RegExp])[] = [
  ["hebrew", /[\u0590-\u05FF\uFB1D-\uFB4F]/u],
  ["arabic", /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/u],
  ["cjk-jp", /[\u3040-\u30FF\u31F0-\u31FF\uFF66-\uFF9F]/u],
  ["cjk-kr", /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7AF]/u],
]

const hanRange = /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/u

function scripts(text: string): FallbackScript[] {
  const found = scriptRanges.flatMap((entry) => (entry[1].test(text) ? [entry[0]] : []))

  // The Japanese and Korean faces also draw the Chinese characters their text mixes in.
  return hanRange.test(text) && !found.some((script) => script.startsWith("cjk-"))
    ? [...found, "cjk-sc"]
    : found
}

/**
 * Reads the families, styles and scripts a deck's text uses, from its slides, layouts, masters and theme, and the
 * scripts its charts use. When the engine's inspection does not decode, the slides' own runs stand in, without theme
 * fonts, chart text or hidden flags.
 */
function deckText(bytes: Uint8Array, snapshot: DeckSnapshot): DeckText {
  let inspected: InspectedDeck | undefined
  try {
    const raw = inspectPresentation(withoutMedia(bytes)) as Partial<InspectedDeck> | null | undefined
    if (raw && Array.isArray(raw.slides)) inspected = raw as InspectedDeck
  } catch {
    inspected = undefined
  }
  if (!inspected) return fromSnapshot(snapshot)

  const schemes =
    inspected.themes?.flatMap((theme) => {
      const scheme = theme.theme?.fontScheme
      return scheme?.majorFont?.latin && scheme.minorFont?.latin
        ? [{ major: scheme.majorFont.latin, minor: scheme.minorFont.latin }]
        : []
    }) ?? []
  const minor = schemes[0]?.minor ?? ""

  const drawings = [
    ...inspected.slides.flatMap((slide) => slide.shapes ?? []),
    ...(inspected.layouts ?? []).flatMap((layout) => layout.shapes ?? []),
    ...(inspected.masters ?? []).flatMap((master) => master.shapes ?? []),
  ]

  const defaults = (inspected.masters ?? []).flatMap((master) =>
    Object.values(master.textStyles ?? {}).flatMap((levels) =>
      levels.flatMap((level) => (level.defaultRun ? [{ text: "", style: level.defaultRun }] : []))
    )
  )

  return summarize(
    [...drawings.flatMap(drawingRuns), ...defaults].flatMap((run) => {
      const family = run.style?.fontFamily
      if (!schemes.length || (family && !family.startsWith("+mn") && !family.startsWith("+mj"))) return [run]
      return schemes.map((scheme) => ({
        ...run,
        style: {
          ...run.style,
          fontFamily: family?.startsWith("+mj") ? scheme.major : scheme.minor,
        },
      }))
    }),
    (family) => (family?.startsWith("+") ? "" : (family ?? "")),
    minor,
    inspected.slides.map((slide) => slide.hidden ?? false),
    (inspected.charts ?? []).flatMap((chart) => chartStrings(chart.chart)).join("")
  )
}

/** A file in the deck's zip package: where its central directory record and its local data sit. */
type Entry = {
  readonly name: string
  readonly record: number
  readonly length: number
  readonly local: number
}

/**
 * The package without its pictures and media. The inspection reads only the deck's text and styles, but returns every
 * picture as base64, which for a deck of photos costs tens of megabytes of engine memory the worker never gives back.
 * Entries keep their compressed bytes. A package this cannot read, such as a ZIP64 one, stays as it is.
 */
function withoutMedia(bytes: Uint8Array): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const end = endOfDirectory(view)

  if (end === undefined) return bytes

  const count = view.getUint16(end + 10, true)
  const directory = view.getUint32(end + 16, true)

  if (count === 0xffff || directory === 0xffffffff || directory > end) return bytes

  const entries = readEntries(view, directory, end, count)

  if (!entries || !entries.some((entry) => entry.name.startsWith("ppt/media/"))) return bytes

  // An entry's local header and data run up to the next entry's, or to the central directory.
  const starts = entries.map((entry) => entry.local).toSorted((left, right) => left - right)

  const kept = entries
    .filter((entry) => !entry.name.startsWith("ppt/media/"))
    .map((entry) => ({
      entry,
      start: entry.local,
      end: starts.find((start) => start > entry.local) ?? directory,
    }))

  // Where each kept entry's local data and directory record land in the new package.
  const locals = offsets(kept.map((part) => part.end - part.start))
  const records = offsets(kept.map((part) => part.entry.length))
  const size = locals.at(-1) ?? 0
  const directorySize = records.at(-1) ?? 0
  const out = new Uint8Array(size + directorySize + 22)
  const writer = new DataView(out.buffer)

  kept.forEach((part, index) => {
    const local = locals[index] ?? 0
    const record = size + (records[index] ?? 0)

    out.set(bytes.subarray(part.start, part.end), local)
    out.set(bytes.subarray(part.entry.record, part.entry.record + part.entry.length), record)
    writer.setUint32(record + 42, local, true)
  })

  const tail = size + directorySize

  out.set(bytes.subarray(end, end + 22), tail)
  writer.setUint16(tail + 8, kept.length, true)
  writer.setUint16(tail + 10, kept.length, true)
  writer.setUint32(tail + 12, directorySize, true)
  writer.setUint32(tail + 16, size, true)
  writer.setUint16(tail + 20, 0, true)

  return out
}

/** Where each length starts when they are laid end to end, then where the last ends. */
function offsets(lengths: readonly number[]) {
  return lengths.reduce(
    (list, length) => {
      list.push((list.at(-1) ?? 0) + length)

      return list
    },
    [0]
  )
}

/** Where the end of central directory record starts, searched back from the end past any comment. */
function endOfDirectory(view: DataView) {
  const last = view.byteLength - 22
  const first = Math.max(0, last - 0xffff)

  for (let at = last; at >= first; at--) if (view.getUint32(at, true) === 0x06054b50) return at

  return undefined
}

/**
 * The central directory's records, from `directory` up to the end record at `end`; undefined when one is malformed: it
 * runs past the directory, or its local header does not sit before it.
 */
function readEntries(view: DataView, directory: number, end: number, count: number) {
  const decoder = new TextDecoder()

  return Array.from({ length: count }).reduce<{ at: number; entries: Entry[] } | undefined>(
    (state) => {
      if (!state || state.at + 46 > end || view.getUint32(state.at, true) !== 0x02014b50) return undefined

      const nameLength = view.getUint16(state.at + 28, true)
      const length =
        46 + nameLength + view.getUint16(state.at + 30, true) + view.getUint16(state.at + 32, true)
      const local = view.getUint32(state.at + 42, true)

      // A local header is 30 bytes before its name and data.
      if (state.at + length > end || local + 30 > directory) return undefined

      const name = decoder.decode(new Uint8Array(view.buffer, view.byteOffset + state.at + 46, nameLength))

      state.entries.push({ name, record: state.at, length, local })

      return { at: state.at + length, entries: state.entries }
    },
    { at: directory, entries: [] }
  )?.entries
}

type Run = { readonly text: string; readonly style: InspectedRunStyle | null | undefined }

function drawingRuns(drawing: InspectedDrawing): Run[] {
  return [
    ...bodyRuns(drawing.text),
    ...(drawing.data?.rows ?? []).flatMap((row) => (row.cells ?? []).flatMap((cell) => bodyRuns(cell.text))),
    ...(drawing.children ?? []).flatMap(drawingRuns),
  ]
}

function bodyRuns(body: InspectedBody | null | undefined): Run[] {
  return (body?.paragraphs ?? []).flatMap((paragraph) =>
    (paragraph.runs ?? []).map((run) => ({
      text: run.text,
      style: {
        fontFamily: run.properties?.fontFamily ?? paragraph.properties?.defaultRun?.fontFamily,
        bold: run.properties?.bold ?? paragraph.properties?.defaultRun?.bold,
        italic: run.properties?.italic ?? paragraph.properties?.defaultRun?.italic,
      },
    }))
  )
}

function fromSnapshot(snapshot: DeckSnapshot): DeckText {
  const runs = (drawings: DeckSnapshot["slides"][number]["shapes"]): Run[] =>
    drawings.flatMap((drawing) => [
      ...drawing.textStories.flatMap((story) =>
        story.paragraphs.flatMap((paragraph) =>
          paragraph.runs.map((run) => ({ text: run.text, style: run.style }))
        )
      ),
      ...runs(drawing.children),
    ])

  return summarize(
    snapshot.slides.flatMap((slide) => runs(slide.shapes)),
    (family) => family ?? "",
    "",
    snapshot.slides.map(() => false)
  )
}

/**
 * Groups runs by the family they resolve to: the theme's body font first, then by how much text each draws. The
 * masters' default runs count too, so a theme font that placeholders inherit without naming it is still found.
 */
function summarize(
  runs: readonly Run[],
  resolve: (family: string | null | undefined) => string,
  theme: string,
  hidden: readonly boolean[],
  chartText = ""
): DeckText {
  const families = new Map<string, { name: string; weight: number; styles: Map<string, FontStyle> }>()
  const body = theme.trim().toLowerCase()
  const text = runs.map((run) => run.text).join("")

  runs.forEach((run) => {
    const name = resolve(run.style?.fontFamily).trim()

    if (!name) return

    const style = { bold: run.style?.bold ?? false, italic: run.style?.italic ?? false }
    const family = families.get(name.toLowerCase()) ?? {
      name,
      weight: 0,
      styles: new Map<string, FontStyle>(),
    }

    family.weight += run.text.length
    family.styles.set(`${style.bold}|${style.italic}`, style)
    families.set(name.toLowerCase(), family)
  })

  return {
    families: [...families.entries()]
      .toSorted((left, right) => rank(right, body) - rank(left, body))
      .map((entry) => ({
        name: entry[1].name,
        // Regular first, so a family's first face is the one its unstyled text draws with.
        styles: [...entry[1].styles.values()].toSorted((left, right) => styleRank(left) - styleRank(right)),
      })),
    scripts: scripts(text + chartText),
    hidden,
  }
}

/** Chart fields that name a font or the workbook cells behind a series, which the chart never draws. */
const undrawnChartKeys = new Set(["font", "categoryFormula", "valueFormula"])

function chartStrings(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(chartStrings)
  if (typeof value !== "object" || value === null) return []

  return Object.entries(value).flatMap(([key, entry]) =>
    undrawnChartKeys.has(key) ? [] : chartStrings(entry)
  )
}

function rank(entry: readonly [string, { readonly weight: number }], body: string) {
  return entry[0] === body ? Number.POSITIVE_INFINITY : entry[1].weight
}

function styleRank(style: FontStyle) {
  return (style.bold ? 1 : 0) + (style.italic ? 2 : 0)
}

/** English Metric Units per CSS pixel. */
const emuPerPixel = 9525

/** The most device pixels one slide's bitmap holds, about a 4K screen: a zoomed slide stays sharp up to it. */
const maxBitmapPixels = 3840 * 2160

/** The longest side a canvas takes in every browser. */
const maxBitmapSide = 16384

/**
 * Shadow pixels a slide may blur, per pixel of its bitmap: sixteen slide-sized shadows before they are dropped. Past
 * it a slide gives up its shadows within about half a second, rather than painting for many seconds.
 */
const shadowPixelsPerPixel = 16

/**
 * How many bytes of decoded pictures stay for repaints; the least recently drawn go first past it. A deck of camera
 * photos holds about 17 MB per picture, even scaled down to `maxImageSide`.
 */
const pictureBudget = 128 * 1024 * 1024

type Size = { readonly width: number; readonly height: number }

/**
 * A picture as the painter draws it: a bitmap, an SVG that the window rasterizes (a worker has no SVG decoder) with
 * the bitmap it last returned, or nothing when the browser cannot decode it.
 */
type Picture =
  | { readonly kind: "bitmap"; readonly bitmap: ImageBitmap; readonly size: Size }
  | {
      readonly kind: "vector"
      readonly blob: Blob
      bitmap: ImageBitmap | undefined
      failed: boolean
    }
  | { readonly kind: "missing" }

type Deck = ReturnType<typeof createDeck>

/** The deck this worker opened, once it has. */
type WorkerState = { deck: Deck | undefined }

const state: WorkerState = { deck: undefined }

serveWorker<SlideMethods>({
  open: async (input) => {
    if (state.deck) throw new Error("The worker already holds a deck")

    await initWasm()

    const bytes = new Uint8Array(input.bytes)
    const handle = openPresentation(bytes)
    const snapshot = handle.snapshot()
    const text = deckText(bytes, snapshot)
    const fonts = slideFonts(handle, workerFonts())

    await fonts.load(text)

    state.deck = createDeck(handle, fonts.layout)

    const size = {
      width: snapshot.widthEmu / emuPerPixel,
      height: snapshot.heightEmu / emuPerPixel,
    }

    return snapshot.slides.map((slide, index): SlideSummary => ({
      ...size,
      name: slide.title || slide.name || "Slide " + (index + 1),
      text: slide.shapes
        .flatMap((shape) =>
          shape.textStories.flatMap((story) =>
            story.paragraphs.map((p) => p.runs.map((run) => run.text).join(""))
          )
        )
        .join("\n"),
      hidden: text.hidden[index] ?? false,
      notes: slide.notes?.trim() || undefined,
    }))
  },
  paint: async (input, signal) => {
    const deck = required()
    const painted = await deck.paint(input.index, input.density, signal).finally(deck.trim)

    return painted.kind === "painted" ? new Transfer(painted, [painted.bitmap]) : painted
  },
  vectors: (input) => required().vectors(input),
})

function required() {
  if (!state.deck) throw new Error("The worker holds no deck")

  return state.deck
}

/** The worker's own font set, which its canvases draw text with. */
function workerFonts() {
  if (!("fonts" in self)) throw new PreviewError({ code: "presentation-no-worker-fonts" })

  // SAFETY: a worker's global scope is a FontFaceSource, whose `fonts` is a FontFaceSet (CSS Font Loading, exposed to
  // workers). The window's types declare it on documents only, and workers expose no FontFaceSet to check against.
  return self.fonts as FontFaceSet
}

function createDeck(handle: PresentationHandle, layout: (index: number) => Promise<SlideDisplayList>) {
  // A frame depends on the slide alone, so a new scale or pixel ratio paints the frame laid out before.
  const frames = new Map<number, Promise<SlideDisplayList | undefined>>()
  const pictures = new Map<string, Promise<Picture>>()
  // The decoded bitmaps, least recently drawn first, which `trim` keeps within `pictureBudget`.
  const drawn = new Map<string, ImageBitmap>()
  const surface = new OffscreenCanvas(1, 1)

  const frame = (index: number) => {
    const cached = frames.get(index)

    if (cached) return cached

    const laid = layout(index).catch(() => undefined)

    frames.set(index, laid)

    return laid
  }

  const decode = async (asset: string): Promise<Picture> => {
    const blob = presentationImageBlob(handle.mediaBytes(asset))

    // SVG decodes through an image element, which a worker lacks.
    if (needsElementDecode(blob)) return { kind: "vector", blob, bitmap: undefined, failed: false }

    const source = await officeImageBitmap(blob).catch(() => undefined)

    if (!source) return { kind: "missing" }
    const size = { width: source.width, height: source.height }
    return { kind: "bitmap", bitmap: await bounded(source), size }
  }

  const picture = (asset: string) => {
    const cached = pictures.get(asset)

    if (cached) return cached

    const decoded = decode(asset).catch((): Picture => ({ kind: "missing" }))

    pictures.set(asset, decoded)

    return decoded
  }

  const tileScale = async (primitive: SlidePrimitive): Promise<SlidePrimitive> => {
    if (primitive.kind === "table" || primitive.kind === "chart") {
      const primitives: SlidePrimitive[] = []
      for (const child of primitive.primitives) primitives.push(await tileScale(child))
      return { ...primitive, primitives }
    }
    if (primitive.kind !== "image" || !primitive.tile || !primitive.assetId) return primitive
    const found = await picture(primitive.assetId)
    if (found.kind !== "bitmap") return primitive
    return {
      ...primitive,
      tile: {
        ...primitive.tile,
        scaleX: primitive.tile.scaleX * (found.size.width / found.bitmap.width),
        scaleY: primitive.tile.scaleY * (found.size.height / found.bitmap.height),
      },
    }
  }

  return {
    paint: async (index: number, density: number, signal: AbortSignal): Promise<SlidePainted> => {
      const laid = await frame(index)

      if (!laid) return { kind: "failed" }

      if (signal.aborted) return { kind: "cancelled" }

      const scale = Math.min(
        density,
        Math.sqrt(maxBitmapPixels / (laid.width * laid.height)),
        maxBitmapSide / Math.max(laid.width, laid.height)
      )

      // One canvas paints every slide: a paint that was withdrawn leaves its pixels for the next to clear, rather than a
      // slide-sized canvas each until the worker collects garbage. A reset context starts as a new canvas's does.
      const canvas = surface
      const width = Math.max(1, Math.round(laid.width * scale))
      const height = Math.max(1, Math.round(laid.height * scale))

      if (canvas.width !== width) canvas.width = width

      if (canvas.height !== height) canvas.height = height

      const context = canvas.getContext("2d")

      if (!context) return { kind: "failed" }

      context.reset()

      const needs = vectorSizes(laid.primitives, scale)
      const wanted = new Map<string, VectorRequest>()

      const resolveImage = async (asset: string) => {
        // A paint that was withdrawn finishes without pictures, and its reply is dropped.
        if (signal.aborted) return null

        const found = await picture(asset)

        if (found.kind === "bitmap") {
          drawn.delete(asset)
          drawn.set(asset, found.bitmap)

          return found.bitmap
        }

        if (found.kind === "missing" || found.failed) return null

        const need = needs.get(asset)

        if (!covers(found.bitmap, need)) wanted.set(asset, { asset, blob: found.blob, size: need })

        if (found.bitmap) {
          drawn.delete(asset)
          drawn.set(asset, found.bitmap)
        }

        return found.bitmap ?? null
      }

      const options = {
        resolveImage,
        maxShadowPixels: canvas.width * canvas.height * shadowPixelsPerPixel,
      }

      const attempt = (list: SlideDisplayList) =>
        // SAFETY: the painter draws through the members a worker's 2D context shares with the window's, and makes its
        // scratch canvases with OffscreenCanvas wherever it exists, as it does in a worker. Only the window's context
        // type is declared, and it has two focus and attribute members the worker's lacks, hence the double cast.
        paintSlide(context as unknown as CanvasRenderingContext2D, list, scale, 1, options).then(
          () => true,
          () => false
        )

      const primitives: SlidePrimitive[] = []
      for (const primitive of laid.primitives) primitives.push(await tileScale(primitive))
      const scaled = { ...laid, primitives }
      const shadowed = await attempt(scaled)

      // Past its shadow budget a slide throws, and paints again without shadows rather than not at all. It first lets
      // through a cancellation that arrived meanwhile, such as a scroll that moved the slide away.
      if (!shadowed) await new Promise((resolve) => setTimeout(resolve))

      if (signal.aborted) return { kind: "cancelled" }

      const done = shadowed || (await attempt(withoutShadows(scaled)))

      if (!done) return { kind: "failed" }

      if (signal.aborted) return { kind: "cancelled" }

      return {
        kind: "painted",
        bitmap: canvas.transferToImageBitmap(),
        vectors: [...wanted.values()],
      }
    },

    /** Closes the least recently drawn pictures past the budget; they decode again when drawn. Call it between paints. */
    trim: () => {
      ;[...drawn].reduce(
        (total, [asset, bitmap]) => {
          if (total <= pictureBudget) return total

          const freed = pixelBytes(bitmap)

          bitmap.close()
          drawn.delete(asset)
          pictures.delete(asset)

          return total - freed
        },
        [...drawn.values()].reduce((total, bitmap) => total + pixelBytes(bitmap), 0)
      )
    },

    /**
     * Keeps the window's rasterized SVG pictures in place of coarser ones. A finer one that a paint at a larger scale
     * returned stays, and so does any one when the window could not rasterize the picture again.
     */
    vectors: (bitmaps: readonly VectorBitmap[]) =>
      Promise.all(
        bitmaps.map(async (entry) => {
          const found = await picture(entry.asset)

          if (found.kind !== "vector") return entry.bitmap?.close()

          if (found.bitmap && (!entry.bitmap || covers(found.bitmap, entry.bitmap)))
            return entry.bitmap?.close()

          found.bitmap?.close()
          drawn.delete(entry.asset)
          found.bitmap = entry.bitmap
          found.failed = !entry.bitmap
          if (entry.bitmap) drawn.set(entry.asset, entry.bitmap)
        })
      ).then(() => undefined),
  }
}

/**
 * The bitmap size each SVG picture on a slide needs at `scale`: its drawn size in device pixels, before cropping and
 * up to `maxImageSide`. A tiled picture repeats at its own size, so it needs exactly that (undefined).
 */
function vectorSizes(primitives: readonly SlidePrimitive[], scale: number) {
  const sizes = new Map<string, Size | undefined>()

  const visit = (primitive: SlidePrimitive): void => {
    if (primitive.kind === "table" || primitive.kind === "chart") return primitive.primitives.forEach(visit)

    if (primitive.kind !== "image" || !primitive.assetId) return

    const asset = primitive.assetId
    const previous = sizes.get(asset)

    if (primitive.tile || (sizes.has(asset) && !previous)) return void sizes.set(asset, undefined)

    const visibleX = 1 - fraction(primitive.crop?.left) - fraction(primitive.crop?.right)
    const visibleY = 1 - fraction(primitive.crop?.top) - fraction(primitive.crop?.bottom)

    if (visibleX <= 0 || visibleY <= 0) return

    const width = Math.max(previous?.width ?? 0, (primitive.w * scale) / visibleX)
    const height = Math.max(previous?.height ?? 0, (primitive.h * scale) / visibleY)
    const shrink = Math.min(1, maxImageSide / Math.max(width, height))

    sizes.set(asset, {
      width: Math.max(1, Math.ceil(width * shrink)),
      height: Math.max(1, Math.ceil(height * shrink)),
    })
  }

  primitives.forEach(visit)

  return sizes
}

function pixelBytes(bitmap: ImageBitmap) {
  return bitmap.width * bitmap.height * 4
}

/** Whether a rasterized SVG picture is as fine as `need`; undefined needs the picture's own size, rasterized once. */
function covers(bitmap: ImageBitmap | undefined, need: Size | undefined) {
  if (!bitmap) return false

  if (!need) return true

  return bitmap.width >= need.width && bitmap.height >= need.height
}

/** A crop fraction as the painter reads it. */
function fraction(value: number | undefined) {
  return value === undefined || !Number.isFinite(value) ? 0 : Math.min(Math.max(value, 0), 1)
}

function withoutShadows(frame: SlideDisplayList): SlideDisplayList {
  const strip = (primitive: SlidePrimitive): SlidePrimitive => {
    if (primitive.kind === "shape" || primitive.kind === "image") {
      const { shadow: _shadow, ...rest } = primitive
      return rest
    }

    if (primitive.kind === "textBox") {
      const { textShadow: _shadow, ...rest } = primitive
      return rest
    }

    if (primitive.kind === "table" || primitive.kind === "chart")
      return { ...primitive, primitives: primitive.primitives.map(strip) }

    return primitive
  }

  return { ...frame, primitives: frame.primitives.map(strip) }
}

/**
 * The picture scaled down to `maxImageSide` when it is larger. Decks of camera photos would otherwise hold about 100 MB
 * per decoded picture for as long as the deck is open.
 */
async function bounded(source: ImageBitmap) {
  const shrink = maxImageSide / Math.max(source.width, source.height)

  if (shrink >= 1) return source

  return createImageBitmap(source, {
    resizeWidth: Math.max(1, Math.round(source.width * shrink)),
    resizeHeight: Math.max(1, Math.round(source.height * shrink)),
    resizeQuality: "high",
  }).then(
    (resized) => {
      source.close()

      return resized
    },
    () => source
  )
}
