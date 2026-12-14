// Adapted from T3 Code (MIT) and opencode (MIT). See LICENSE.opencode.
import type { SheetInfo, XlsxAnchor } from "@betteroffice/xlsx"
import {
  extendTo,
  normalizeRange,
  rangeRect,
  selectionAt,
  type CellAddr,
  type CellRange,
  type GridMeta,
  type HyperlinkRegion,
  type Selection,
} from "@betteroffice/xlsx/headless"
import type { WorkbookView } from "../preview-utils"
import type { Method } from "./worker-rpc"

/** A visible sheet: its index in the workbook and its tab name. */
export type SheetTab = { readonly index: number; readonly name: string }

/** What a sheet's grid needs from the workbook before its first frame. */
export type SheetLayout = {
  readonly info: SheetInfo
  /** The used range; undefined for an empty sheet. */
  readonly used: CellRange | undefined
  readonly merges: readonly CellRange[]
  readonly hidden: { readonly rows: readonly Span[]; readonly columns: readonly Span[] }
  /** How far the charts reach, in the engine's scroll coordinates. */
  readonly chartWidth: number
  readonly chartHeight: number
}

/** A viewport, in CSS pixels and the engine's scroll coordinates: the frozen panes, then the cells past them from `x`, `y`. */
export type SheetViewport = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** The cells of one viewport. */
export type SheetFrameRequest = {
  readonly sheet: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  /** Device pixels per CSS pixel. */
  readonly ratio: number
  /** Where the cells start inside the bitmap's first device pixel, so a frame lands where a direct paint would. */
  readonly offset: { readonly x: number; readonly y: number }
  /**
   * A larger viewport around this one to draw instead, so the frame still covers the screen after a scroll that
   * outruns the next frame. The worker draws the requested viewport alone where the engine refuses the larger one.
   */
  readonly wider: SheetViewport | undefined
}

/** A painted frame: the bitmap and the little geometry the window needs to draw headers, select and follow links. */
export type SheetFrame = {
  /** The cells, `offset` device pixels in from its top-left corner. */
  readonly bitmap: ImageBitmap
  /** The viewport the bitmap shows: the requested one, or a wider one with the margin. */
  readonly viewport: SheetViewport
  readonly grid: GridMeta | undefined
  readonly hyperlinks: readonly HyperlinkRegion[]
  /** The frozen panes' size in the frame. */
  readonly frozen: { readonly width: number; readonly height: number }
  /** Where the sheet's last cell ends, past the frozen panes; undefined when the engine cannot tell. */
  readonly end: { readonly x: number; readonly y: number } | undefined
}

/** The workbook worker's methods. Every method but `open` needs the workbook `open` opened. */
export type SheetMethods = {
  /**
   * Opens the file's bytes and the sheet to show first: the active one, or the first visible one when the workbook was
   * saved on a hidden sheet. Undefined when no sheet is visible.
   */
  readonly open: Method<
    { readonly bytes: ArrayBuffer; readonly view: WorkbookView },
    { readonly tabs: readonly SheetTab[]; readonly layout: SheetLayout } | undefined
  >
  /** Makes a sheet the active one; rejects, leaving the sheet before it active, when it cannot open. */
  readonly show: Method<{ readonly sheet: number }, SheetLayout>
  /** Preview-only size changes in CSS pixels; the source file is never saved. */
  readonly resize: Method<
    {
      readonly sheet: number
      readonly axis: "row" | "column"
      readonly index: number
      readonly delta: number
    },
    Pick<SheetLayout, "info" | "chartWidth" | "chartHeight">
  >
  /** Paints a frame; undefined when even its smallest tiles cannot be drawn. */
  readonly frame: Method<SheetFrameRequest, SheetFrame | undefined>
  /** Where a cell starts and where the cell past it starts, to scroll it into view. */
  readonly position: Method<
    { readonly sheet: number; readonly cell: CellAddr },
    { readonly start: { x: number; y: number }; readonly next: { x: number; y: number } } | undefined
  >
  /** The cells' text as they show, row by row, for screen readers. */
  readonly cells: Method<
    { readonly sheet: number; readonly range: CellRange },
    readonly (readonly string[])[]
  >
  /** The cells as they show, as tab-separated text to paste; undefined when they cannot be read. */
  readonly copy: Method<{ readonly sheet: number; readonly range: CellRange }, string | undefined>
}

/** Signed numeric display text can bypass TSV formula escaping for a known numeric cell. */
export function isSignedNumberDisplay(text: string): boolean {
  return /^[-+][\d\s.,%\p{Sc}]+(?:e[-+]\d+)?$/iu.test(text)
}

/** The sheet's last cell, zero-based: row 1,048,576 in column XFD. */
export const lastCell = { row: 1048575, col: 16383 }

/** A column's letters, such as "A", "Z" or "AA". */
export function columnName(index: number): string {
  return (index < 26 ? "" : columnName(Math.floor(index / 26) - 1)) + String.fromCharCode(65 + (index % 26))
}

/** The cells an export anchor names: one range for a cell or range anchor, none for any other kind. */
export function anchorRange(anchor: XlsxAnchor): CellRange[] {
  if (anchor.kind !== "cell" && anchor.kind !== "range") return []

  const range = parseRange(anchor.a1)

  return range ? [range] : []
}

/** An A1 cell or range, such as "B2" or "A1:F20"; undefined for anything else. */
export function parseRange(a1: string): CellRange | undefined {
  // A lone cell is its own last corner; an empty one, as in "A1:", names no range.
  const corners = a1.split(":")
  const first = parseCell(corners[0] ?? "")
  const last = corners.length === 1 ? first : parseCell(corners[1] ?? "")

  if (!first || !last) return undefined

  return {
    top: Math.min(first.row, last.row),
    left: Math.min(first.col, last.col),
    bottom: Math.max(first.row, last.row),
    right: Math.max(first.col, last.col),
  }
}

/** Grows a range until it covers every merged cell it touches, as Excel selects. */
export function coverMerges(range: CellRange, merges: readonly CellRange[]): CellRange {
  let grown = range
  for (let pass = 0; pass < 2; pass++) {
    const next = merges.reduce(
      (current, merge) =>
        overlaps(current, merge)
          ? {
              top: Math.min(current.top, merge.top),
              left: Math.min(current.left, merge.left),
              bottom: Math.max(current.bottom, merge.bottom),
              right: Math.max(current.right, merge.right),
            }
          : current,
      grown
    )
    if (same(next, grown)) return next
    grown = next
  }

  // Each overlap inequality becomes true only once as the selection grows. Sweep sorted
  // edges so a chain of merges cannot force repeated full scans or recursive stack growth.
  const sweeps = (
    [
      { mergeEdge: "top", rangeEdge: "bottom", direction: 1 },
      { mergeEdge: "bottom", rangeEdge: "top", direction: -1 },
      { mergeEdge: "left", rangeEdge: "right", direction: 1 },
      { mergeEdge: "right", rangeEdge: "left", direction: -1 },
    ] as const
  ).map(({ mergeEdge, rangeEdge, direction }) => ({
    rangeEdge,
    direction,
    position: 0,
    edges: merges
      .map((merge, index) => ({ index, value: direction * merge[mergeEdge] }))
      .sort((a, b) => a.value - b.value),
  }))
  const crossed = new Uint8Array(merges.length)
  let changed
  do {
    changed = false
    for (const sweep of sweeps) {
      let edge = sweep.edges[sweep.position]
      while (edge && edge.value <= sweep.direction * grown[sweep.rangeEdge]) {
        const index = edge.index
        crossed[index] = crossed[index]! + 1
        if (crossed[index] === 4) {
          const merge = merges[index]!
          const next = {
            top: Math.min(grown.top, merge.top),
            left: Math.min(grown.left, merge.left),
            bottom: Math.max(grown.bottom, merge.bottom),
            right: Math.max(grown.right, merge.right),
          }
          changed ||= !same(grown, next)
          grown = next
        }
        edge = sweep.edges[++sweep.position]
      }
    }
  } while (changed)

  return grown
}

/**
 * Moves a selection around merged cells like Excel: a range steps past merged cells (see `stepRange`); a collapsed
 * move into one selects its first cell unless that cell is hidden, and a step that stays inside the merged cell it
 * started from steps past it. `extend` is false for Ctrl/Cmd moves, which jump: they keep the engine's range and
 * leave a range on the first cell of the merged cell they land in.
 */
export function settleMerges(
  previous: Selection,
  next: Selection,
  merges: readonly CellRange[],
  hidden: HiddenSpans,
  extend = true
): Selection {
  if (!collapsed(next)) return extend ? stepRange(previous, next, merges) : next

  const merge = merges.find((candidate) => contains(candidate, next.focus))

  if (!merge) return next

  if (
    sameCell(previous.anchor, next.focus) ||
    (!extend && !collapsed(previous)) ||
    !contains(merge, previous.focus)
  )
    return selectionAt(mergeFocus(next.focus, merge, hidden))

  const cell = {
    row: Math.min(
      lastCell.row,
      Math.max(0, past(previous.focus.row, next.focus.row, merge.top, merge.bottom))
    ),
    col: Math.min(
      lastCell.col,
      Math.max(0, past(previous.focus.col, next.focus.col, merge.left, merge.right))
    ),
  }

  const landed = merges.find((candidate) => contains(candidate, cell))

  return selectionAt(mergeFocus(cell, landed, hidden))
}

/** Extends a selection to a cell, as a drag or Shift+click does; a cell in the anchor's merged cell selects just it. */
export function extendSelection(from: Selection, cell: CellAddr, merges: readonly CellRange[]) {
  return sameMerge(from.anchor, cell, merges) ? selectionAt(from.anchor) : extendTo(from, cell)
}

/**
 * One Shift+Arrow step of a range along the axis it moved. A step the merged cells swallow (the covered range does not
 * change) goes past the covered edge when growing, or back to the farthest focus that drops a merged cell when
 * shrinking. A range left inside one merged cell collapses to its anchor.
 */
function stepRange(previous: Selection, next: Selection, merges: readonly CellRange[]): Selection {
  const { anchor, focus } = next
  const rowMoved = focus.row !== previous.focus.row
  if (rowMoved === (focus.col !== previous.focus.col)) return next

  const axis = rowMoved ? "row" : "col"
  const at = (index: number): Selection => ({ anchor, focus: { ...focus, [axis]: index } })
  const cover = (index: number) => coverMerges(normalizeRange(at(index)), merges)
  const from = previous.focus[axis]
  const to = focus[axis]
  const covered = cover(from)

  if (!same(covered, cover(to))) return sameMerge(anchor, focus, merges) ? selectionAt(anchor) : next

  const growing = to > from ? to > anchor[axis] : to < anchor[axis]
  if (!growing && sameMerge(anchor, focus, merges)) return selectionAt(anchor)
  const low = rowMoved ? "top" : "left"
  const high = rowMoved ? "bottom" : "right"
  const stepPast = () => {
    const edge = past(from, to, covered[low], covered[high])
    return edge < 0 || edge > lastCell[axis] ? previous : at(edge)
  }
  if (growing) return stepPast()

  if (same(covered, cover(anchor[axis]))) {
    // Only the anchor's own merged cell flips the range to its far side; another merge keeps the engine's step.
    const own = merges.find((merge) => contains(merge, anchor))
    return own?.[low] === covered[low] && own[high] === covered[high] ? stepPast() : next
  }

  // The covered range only grows with the focus's distance from the anchor, so a binary search finds the step back.
  let near = anchor[axis]
  let far = to
  while (Math.abs(far - near) > 1) {
    const mid = (near + far) >> 1
    if (same(covered, cover(mid))) far = mid
    else near = mid
  }
  return sameMerge(anchor, at(near).focus, merges) ? selectionAt(anchor) : at(near)
}

/** A run of hidden rows or columns, zero-based and inclusive. */
export type Span = { readonly start: number; readonly end: number }
type HiddenSpans = { readonly rows: readonly Span[]; readonly columns: readonly Span[] }

/** Hidden row spans such as "5:7", or column spans such as "C:D", as the export lists them. */
export function parseSpans(spans: readonly string[], axis: "rows" | "columns"): Span[] {
  return spans.flatMap((span) => {
    const [first = "", last = first] = span.split(":")
    const start = axis === "rows" ? Number(first) - 1 : columnIndex(first)
    const end = axis === "rows" ? Number(last) - 1 : columnIndex(last)

    return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start
      ? [{ start, end }]
      : []
  })
}

/**
 * Moves a selection's focus off hidden rows and columns, on in the direction it moved, as Excel's arrow keys skip
 * them. A move that hits a hidden edge lands on the nearest visible cell back toward where it started, and a single
 * cell that lands in a merged cell selects its first cell unless that cell is hidden.
 */
export function skipHidden(
  from: CellAddr,
  selection: Selection,
  hidden: HiddenSpans,
  merges: readonly CellRange[]
): Selection {
  const focus = {
    row: clear(from.row, selection.focus.row, hidden.rows, lastCell.row),
    col: clear(from.col, selection.focus.col, hidden.columns, lastCell.col),
  }

  if (focus.row === selection.focus.row && focus.col === selection.focus.col) return selection

  if (collapsed(selection)) {
    const merge = merges.find((candidate) => contains(candidate, focus))
    if (merge && contains(merge, from)) return selectionAt(from)
    return selectionAt(mergeFocus(focus, merge, hidden))
  }

  if (sameMerge(selection.anchor, focus, merges)) return selectionAt(selection.anchor)
  return { anchor: selection.anchor, focus }
}

/**
 * Selects a cell, or the first visible cell of the merged cell holding it. A hidden row or column the cell cannot
 * leave within its merge gives way to the nearest visible one after it, then before it, and a merged cell it lands in
 * that way is selected from its own first visible cell.
 */
export function selectCell(cell: CellAddr, merges: readonly CellRange[], hidden: HiddenSpans): Selection {
  const merge = merges.find((candidate) => contains(candidate, cell)) ?? {
    top: cell.row,
    bottom: cell.row,
    left: cell.col,
    right: cell.col,
  }
  const firstVisible = (range: CellRange) => ({
    row: visible(range.top, range.bottom, hidden.rows, lastCell.row),
    col: visible(range.left, range.right, hidden.columns, lastCell.col),
  })
  const landed = firstVisible(merge)
  const target = merges.find((candidate) => contains(candidate, landed))
  return selectionAt(target ? firstVisible(target) : landed)
}

function visible(start: number, end: number, spans: readonly Span[], last: number) {
  let index = start
  while (index <= last) {
    const span = hiddenSpan(index, spans)
    if (!span) return index
    index = span.end + 1
  }
  index = start - 1
  while (index >= 0) {
    const span = hiddenSpan(index, spans)
    if (!span) return index
    index = span.start - 1
  }
  return start
}

/** Runs an engine call that throws on input it cannot take, such as a viewport with too many cells to draw. */
export function attempt<T>(run: () => T): T | undefined {
  try {
    return run()
  } catch {
    return undefined
  }
}

/** Whether a range holds a cell. */
export function contains(range: CellRange, cell: CellAddr) {
  return (
    cell.row >= range.top && cell.row <= range.bottom && cell.col >= range.left && cell.col <= range.right
  )
}

function parseCell(a1: string): CellAddr | undefined {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d*)$/i.exec(a1)

  if (!match) return undefined

  const col = columnIndex(match[1]!)
  const row = Number(match[2]) - 1

  if (col > lastCell.col || row > lastCell.row) return undefined

  return { row, col }
}

/** A column's zero-based index from its letters; NaN for anything but one to three letters. */
function columnIndex(letters: string) {
  if (!/^[A-Z]{1,3}$/i.test(letters)) return Number.NaN

  return [...letters.toUpperCase()].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1
}

/** Where a move along one axis lands once past any hidden span it ended in. */
function clear(from: number, to: number, spans: readonly Span[], last: number): number {
  const span = hiddenSpan(to, spans)

  if (!span || to === from) return to

  const forward = to > from
  const next = forward ? span.end + 1 : span.start - 1

  if (next < 0 || next > last) {
    let back = forward ? span.start - 1 : span.end + 1
    while (forward ? back > from : back < from) {
      const hidden = hiddenSpan(back, spans)
      if (!hidden) return back
      back = forward ? hidden.start - 1 : hidden.end + 1
    }
    return from
  }

  return clear(from, next, spans, last)
}

function hiddenSpan(index: number, spans: readonly Span[]) {
  return spans.find((candidate) => index >= candidate.start && index <= candidate.end)
}

/** One step along an axis: past the merge's far edge in the direction of the move, or where it was. */
function past(from: number, to: number, low: number, high: number) {
  if (to > from) return high + 1

  if (to < from) return low - 1

  return from
}

function mergeFocus(cell: CellAddr, merge: CellRange | undefined, hidden: HiddenSpans): CellAddr {
  return merge &&
    !hidden.rows.some((span) => merge.top >= span.start && merge.top <= span.end) &&
    !hidden.columns.some((span) => merge.left >= span.start && merge.left <= span.end)
    ? { row: merge.top, col: merge.left }
    : cell
}

function sameMerge(a: CellAddr, b: CellAddr, merges: readonly CellRange[]) {
  return merges.some((merge) => contains(merge, a) && contains(merge, b))
}

function sameCell(a: CellAddr, b: CellAddr) {
  return a.row === b.row && a.col === b.col
}

function collapsed(selection: Selection) {
  return sameCell(selection.anchor, selection.focus)
}

function overlaps(a: CellRange, b: CellRange) {
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top
}

function same(a: CellRange, b: CellRange) {
  return a.top === b.top && a.left === b.left && a.bottom === b.bottom && a.right === b.right
}

/** Excel's light headers and green selection. The sheet keeps them on its white paper in every theme. */
const colours = {
  header: "#f5f5f5",
  label: "#5c5c5c",
  line: "#d4d4d4",
  edge: "#bdbdbd",
  corner: "#c8c8c8",
  selectedHeader: "#d3ecdd",
  selectedLabel: "#185c37",
  accent: "#217346",
  selection: "rgba(33, 115, 70, 0.12)",
}

const font = "11px ui-sans-serif, system-ui, sans-serif"

/** The height of the column headers, in CSS pixels. */
export const headerHeight = 20

/** The sizes of the header strips, in CSS pixels: the row headers' width and the column headers' height. */
export type Headers = { readonly width: number; readonly height: number }

/**
 * The frozen panes' size in a frame: the offset of the first track past them. Without panes, the first track can start
 * before the frame, part of it scrolled away.
 */
export function frozenSize(
  grid: GridMeta | undefined,
  frozen: { readonly rows: number; readonly cols: number }
) {
  if (!grid) return { width: 0, height: 0 }

  const pane = (
    offsets: readonly number[],
    start: number,
    indices: readonly number[] | undefined,
    count: number
  ) => {
    if (count === 0) return 0

    const first = offsets.findIndex(
      (_, position) => position === offsets.length - 1 || trackIndex(start, indices, position) >= count
    )

    return Math.max(0, offsets[first] ?? 0)
  }

  return {
    width: pane(grid.colOffsets, grid.startCol, grid.colIndices, frozen.cols),
    height: pane(grid.rowOffsets, grid.startRow, grid.rowIndices, frozen.rows),
  }
}

/** A frame from the workbook worker and the request it answers, which says where its cells sit. */
export type Painted = { readonly request: SheetFrameRequest; readonly frame: SheetFrame }

/**
 * Draws a frame's cells beside the headers at the current scroll position. A frame painted at another position, as one
 * is while the next renders, moves with the scroll: the frozen panes stay put and the cells past them shift, leaving
 * the paper where the frame has no cells yet.
 */
export function paintCells(
  context: CanvasRenderingContext2D,
  painted: Painted,
  input: {
    readonly ratio: number
    readonly headers: Headers
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
) {
  const request = painted.request
  const bitmap = painted.frame.bitmap
  const panes = painted.frame.frozen
  const ratio = input.ratio
  const scale = ratio / request.ratio
  const origin = { x: input.headers.width * ratio, y: input.headers.height * ratio }

  // Each side splits at the frozen panes: the panes stay put, the cells past them follow the scroll.
  const columns = [
    { start: 0, end: Math.min(panes.width, input.width), shift: 0 },
    { start: panes.width, end: input.width, shift: painted.frame.viewport.x - input.x },
  ]

  const rows = [
    { start: 0, end: Math.min(panes.height, input.height), shift: 0 },
    { start: panes.height, end: input.height, shift: painted.frame.viewport.y - input.y },
  ]

  // The whole canvas clears, headers included: their edges cover part of a device pixel, which would darken with every
  // paint drawn over the last.
  context.save()
  context.setTransform(1, 0, 0, 1, 0, 0)
  context.clearRect(0, 0, context.canvas.width, context.canvas.height)

  rows.forEach((row) =>
    columns.forEach((column) => {
      if (row.end <= row.start || column.end <= column.start) return

      // A shifted bitmap's frozen pixels must never enter a scrolling pane.
      const left = Math.round(origin.x + Math.max(column.start, column.start + column.shift) * ratio)
      const top = Math.round(origin.y + Math.max(row.start, row.start + row.shift) * ratio)
      const right = Math.round(origin.x + column.end * ratio)
      const bottom = Math.round(origin.y + row.end * ratio)
      if (left >= right || top >= bottom) return

      context.save()
      context.beginPath()
      context.rect(left, top, right - left, bottom - top)
      context.clip()
      // Whole device pixels, so a frame at its own position lands exactly where the worker painted its cells.
      context.drawImage(
        bitmap,
        Math.round(origin.x + column.shift * ratio - request.offset.x * scale),
        Math.round(origin.y + row.shift * ratio - request.offset.y * scale),
        bitmap.width * scale,
        bitmap.height * scale
      )
      context.restore()
    })
  )

  context.restore()
}

/**
 * A frame's grid at another scroll position, moved as `paintCells` moves its cells: the tracks past the frozen panes
 * shift by `shift`, and never under the panes, so headers, selection and hit tests follow the cells on screen.
 */
export function shiftGrid(
  grid: GridMeta,
  frozen: { readonly rows: number; readonly cols: number },
  panes: { readonly width: number; readonly height: number },
  shift: { readonly x: number; readonly y: number }
): GridMeta {
  if (shift.x === 0 && shift.y === 0) return grid

  const axis = (
    offsets: readonly number[],
    start: number,
    indices: readonly number[] | undefined,
    count: number,
    edge: number,
    by: number
  ) => {
    // The offsets up to the panes' far edge belong to the panes; without panes, every track moves.
    const fixed =
      count === 0 ? -1 : offsets.findIndex((_, position) => trackIndex(start, indices, position) >= count)

    return offsets.map((offset, position) => {
      if (fixed === -1 && count > 0) return offset

      if (position <= fixed) return offset

      return count === 0 ? offset + by : Math.max(edge, offset + by)
    })
  }

  return {
    ...grid,
    colOffsets: axis(grid.colOffsets, grid.startCol, grid.colIndices, frozen.cols, panes.width, shift.x),
    rowOffsets: axis(grid.rowOffsets, grid.startRow, grid.rowIndices, frozen.rows, panes.height, shift.y),
  }
}

/** The sheet row or column at a position in a frame's grid: its indices when tracks are skipped, else consecutive. */
function trackIndex(start: number, indices: readonly number[] | undefined, position: number) {
  return indices?.[position] ?? start + position
}

/**
 * Draws the column letters and row numbers of a frame's tracks, frozen panes first, along the top and left edges.
 * Hidden tracks have no width in the grid, so they get no header.
 */
export function paintHeaders(
  context: CanvasRenderingContext2D,
  input: {
    readonly grid: GridMeta
    readonly ratio: number
    readonly headers: Headers
    readonly width: number
    readonly height: number
    readonly selected: CellRange | undefined
  }
) {
  const grid = input.grid
  const headers = input.headers
  const selected = input.selected

  context.save()
  context.setTransform(input.ratio, 0, 0, input.ratio, 0, 0)
  context.fillStyle = colours.header
  context.fillRect(0, 0, input.width, headers.height)
  context.fillRect(0, 0, headers.width, input.height)
  context.font = font
  context.textAlign = "center"
  context.textBaseline = "middle"

  grid.colOffsets.slice(0, -1).forEach((offset, position) => {
    const index = trackIndex(grid.startCol, grid.colIndices, position)

    paintHeader(context, {
      x: headers.width + offset,
      y: 0,
      width: grid.colOffsets[position + 1]! - offset,
      height: headers.height,
      label: columnName(index),
      selected: !!selected && index >= selected.left && index <= selected.right,
      clip: { x: headers.width, width: input.width - headers.width },
    })
  })
  grid.rowOffsets.slice(0, -1).forEach((offset, position) => {
    const index = trackIndex(grid.startRow, grid.rowIndices, position)

    paintHeader(context, {
      x: 0,
      y: headers.height + offset,
      width: headers.width,
      height: grid.rowOffsets[position + 1]! - offset,
      label: String(index + 1),
      selected: !!selected && index >= selected.top && index <= selected.bottom,
      clip: { y: headers.height, height: input.height - headers.height },
    })
  })

  line(context, colours.edge, 0, headers.height, input.width, headers.height)
  line(context, colours.edge, headers.width, 0, headers.width, input.height)
  // Excel's select-all corner: a small triangle pointing at the cells.
  context.fillStyle = colours.corner
  context.beginPath()
  context.moveTo(headers.width - 4, headers.height - 12)
  context.lineTo(headers.width - 4, headers.height - 4)
  context.lineTo(headers.width - 12, headers.height - 4)
  context.closePath()
  context.fill()
  context.restore()
}

/** Outlines the selected range and tints it, leaving its active cell clear, in the cells beside the headers. */
export function paintSelection(
  context: CanvasRenderingContext2D,
  input: {
    readonly grid: GridMeta
    readonly ratio: number
    readonly headers: Headers
    readonly width: number
    readonly height: number
    readonly range: CellRange
    readonly active: CellRange
  }
) {
  const range = rangeRect(input.grid, input.range)

  if (!range || range.w <= 0 || range.h <= 0) return

  const active = rangeRect(input.grid, input.active)

  context.save()
  context.setTransform(
    input.ratio,
    0,
    0,
    input.ratio,
    input.headers.width * input.ratio,
    input.headers.height * input.ratio
  )
  context.beginPath()
  context.rect(0, 0, input.width, input.height)
  context.clip()

  if (!sameRect(range, active)) {
    context.beginPath()
    context.rect(range.x, range.y, range.w, range.h)

    if (active) context.rect(active.x, active.y, active.w, active.h)

    context.fillStyle = colours.selection
    context.fill("evenodd")
  }

  context.strokeStyle = colours.accent
  context.lineWidth = 2
  context.strokeRect(range.x, range.y, range.w, range.h)
  context.restore()
}

function paintHeader(
  context: CanvasRenderingContext2D,
  header: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
    readonly label: string
    readonly selected: boolean
    readonly clip: {
      readonly x?: number
      readonly y?: number
      readonly width?: number
      readonly height?: number
    }
  }
) {
  if (header.width <= 0 || header.height <= 0) return

  const columns = header.y === 0

  context.save()
  context.beginPath()
  context.rect(
    header.clip.x ?? header.x,
    header.clip.y ?? header.y,
    header.clip.width ?? header.width,
    header.clip.height ?? header.height
  )
  context.clip()

  // A selected header is tinted, with a bar on the edge that meets the cells.
  if (header.selected) {
    context.fillStyle = colours.selectedHeader
    context.fillRect(header.x, header.y, header.width, header.height)
    context.fillStyle = colours.accent
    context.fillRect(
      columns ? header.x : header.x + header.width - 2,
      columns ? header.y + header.height - 2 : header.y,
      columns ? header.width : 2,
      columns ? 2 : header.height
    )
  }

  // A track too small for its label shows none, rather than labels piled over each other.
  if (columns ? context.measureText(header.label).width + 2 <= header.width : header.height >= 9) {
    context.fillStyle = header.selected ? colours.selectedLabel : colours.label
    context.fillText(header.label, header.x + header.width / 2, header.y + header.height / 2 + 0.5)
  }

  // The line after the header, where the gridline between its cells and the next ones meets it.
  const x = columns ? header.x + header.width : header.x
  const y = columns ? header.y : header.y + header.height

  line(context, colours.line, x, y, columns ? x : x + header.width, columns ? y + header.height : y)

  context.restore()
}

/** A one-pixel line centred on its coordinates, as the display list draws gridlines, so the two meet. */
function line(
  context: CanvasRenderingContext2D,
  colour: string,
  x1: number,
  y1: number,
  x2: number,
  y2: number
) {
  context.strokeStyle = colour
  context.lineWidth = 1
  context.beginPath()
  context.moveTo(x1, y1)
  context.lineTo(x2, y2)
  context.stroke()
}

function sameRect(a: { x: number; y: number; w: number; h: number }, b: typeof a | null) {
  return !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
}
