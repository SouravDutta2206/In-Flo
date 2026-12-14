// Adapted from T3 Code (MIT) and opencode (MIT). See LICENSE.opencode.
import {
  initWasm,
  openWorkbook,
  paintDisplayList,
  toTsv,
  type DisplayList,
  type SheetInfo,
  type WorkbookHandle,
  type XlsxRangeTarget,
} from "@betteroffice/xlsx"
import type { CellRange } from "@betteroffice/xlsx/headless"
import { maximumColumnWidth, maximumRowHeight, minimumTrackSize, type WorkbookView } from "../preview-utils"
import { sheetFonts } from "./office-fonts"
import {
  anchorRange,
  attempt,
  frozenSize,
  isSignedNumberDisplay,
  lastCell,
  parseRange,
  parseSpans,
  type SheetLayout,
  type SheetMethods,
  type SheetTab,
  type SheetViewport,
} from "./sheet-helpers"
import { serveWorker, Transfer } from "./worker-rpc"

/** The most tiles a side of a frame splits into before the frame gives up. */
const maxSplit = 8

/**
 * How far a tile reaches past each of its seams, in CSS pixels. The engine draws pane dividers and cut tracks at a
 * frame's edges, which the next tile has to cover, and the seam falls inside a device pixel.
 */
const seamOverlap = 8

/**
 * How far before a frame its cells are drawn from, in CSS pixels. The engine draws only the cells from a viewport's
 * first track on, so the text of a cell before it, overflowing or merged into the frame, would vanish with that cell.
 */
const reach = { x: 1024, y: 512 }

/** Part of a frame: its display list, where its origin sits in the frame, and where it starts to show. */
type Tile = {
  readonly list: DisplayList
  readonly x: number
  readonly y: number
  readonly clipX: number
  readonly clipY: number
}

/**
 * A frame of cells: the tiles that draw it, one display list for its grid and links, without draw commands, and the
 * viewport it shows. The tiles' cells past the frozen panes start `behind` the viewport's.
 */
export type Frame = {
  readonly list: DisplayList
  readonly tiles: readonly Tile[]
  readonly viewport: SheetViewport
  readonly behind: { readonly x: number; readonly y: number }
  readonly panes: { readonly width: number; readonly height: number }
}

/**
 * The cells of one viewport, as the engine draws them; `undefined` when even its smallest tiles fail. A `wider`
 * viewport around it is drawn instead when the engine takes it whole.
 */
function drawFrame(
  workbook: WorkbookHandle,
  viewport: SheetViewport,
  frozen: { readonly rows: number; readonly cols: number },
  wider?: SheetViewport
): Frame | undefined {
  return (wider && reaching(workbook, wider, frozen, false)) || reaching(workbook, viewport, frozen, true)
}

/** A frame of `viewport` drawn from up to `reach` before it, split into tiles when `split` and the engine needs it. */
function reaching(
  workbook: WorkbookHandle,
  viewport: SheetViewport,
  frozen: { readonly rows: number; readonly cols: number },
  split: boolean
): Frame | undefined {
  // One row and one column of the viewport give its tracks, and so where its frozen panes end.
  const columns = untruncated(workbook, { ...viewport, height: 1 })?.grid
  const rows = untruncated(workbook, { ...viewport, width: 1 })?.grid

  if (!columns || !rows) return undefined

  const grid = {
    startRow: rows.startRow,
    ...(rows.rowIndices ? { rowIndices: rows.rowIndices } : {}),
    rowOffsets: rows.rowOffsets,
    startCol: columns.startCol,
    ...(columns.colIndices ? { colIndices: columns.colIndices } : {}),
    colOffsets: columns.colOffsets,
  }
  const panes = frozenSize(grid, frozen)
  const behind = { x: Math.min(reach.x, viewport.x), y: Math.min(reach.y, viewport.y) }
  const area = {
    x: viewport.x - behind.x,
    y: viewport.y - behind.y,
    width: viewport.width + behind.x,
    height: viewport.height + behind.y,
  }
  const whole = untruncated(workbook, area)
  // The engine refuses a viewport with too many cells, as a wide pane of narrow columns has.
  const tiles = whole
    ? [{ list: whole, x: 0, y: 0, clipX: 0, clipY: 0 }]
    : split
      ? tiled(workbook, area, panes, 2)
      : undefined

  if (!tiles) return undefined

  const hyperlinks = tiles.flatMap((tile) => tile.list.hyperlinks ?? [])

  return {
    list: { width: viewport.width, height: viewport.height, commands: [], grid, hyperlinks },
    tiles,
    viewport,
    behind,
    panes,
  }
}

/**
 * A frame whose chart text names real fonts. The engine leaves the theme's `+mj-lt` and `+mn-lt` in chart text and the
 * painter sets chart families as CSS as they are, so an unresolved or missing family would keep the previous font.
 */
function chartFonts(frame: Frame, theme: { readonly major: string; readonly minor: string }): Frame {
  const family = (name: string) => {
    const resolved = name.startsWith("+mj-") ? theme.major : name.startsWith("+mn-") ? theme.minor : name
    return `"${resolved.replaceAll('"', "")}", sans-serif`
  }

  return {
    ...frame,
    tiles: frame.tiles.map((tile) => ({
      ...tile,
      list: {
        ...tile.list,
        commands: tile.list.commands.map((command) =>
          command.op === "text" && command.chart
            ? { ...command, fontFamily: family(command.fontFamily ?? theme.minor) }
            : command
        ),
      },
    })),
  }
}

/**
 * Draws a frame's tiles with the cells' top-left corner at `origin`, in device pixels, each tile from its seam on, so a
 * tile covers the panes it repeats. The cells past the frozen panes move back by `behind`; the panes stay put.
 */
function paintFrame(
  context: OffscreenCanvasRenderingContext2D,
  frame: Frame,
  input: { readonly ratio: number; readonly origin: { readonly x: number; readonly y: number } }
) {
  const ratio = input.ratio
  const origin = input.origin
  // SAFETY: the painter draws through the members a worker's 2D context shares with the window's. Only the window's
  // context type is declared, and it has focus and attribute members the worker's lacks, hence the double cast.
  const painter = context as unknown as CanvasRenderingContext2D
  const tiled = frame.tiles.length > 1
  const text = tiled ? new OffscreenCanvas(context.canvas.width, context.canvas.height) : undefined
  const textContext = text?.getContext("2d")
  const columns = bands(frame.panes.width, frame.behind.x)
  const rows = bands(frame.panes.height, frame.behind.y)
  const parts = frame.tiles.flatMap((tile) =>
    rows.flatMap((row) =>
      columns.flatMap((column) => {
        const left = Math.max(column.start, tile.clipX - column.shift)
        const top = Math.max(row.start, tile.clipY - row.shift)

        if (left >= column.end || top >= row.end) return []

        const clip = {
          left: Math.round(origin.x + left * ratio),
          top: Math.round(origin.y + top * ratio),
          right: Math.round(origin.x + column.end * ratio),
          bottom: Math.round(origin.y + row.end * ratio),
        }

        return [
          {
            tile,
            at: {
              x: origin.x + (tile.x - column.shift) * ratio,
              y: origin.y + (tile.y - row.shift) * ratio,
            },
            clip:
              left === 0 && top === 0 && column.end === Infinity && row.end === Infinity ? undefined : clip,
          },
        ]
      })
    )
  )
  const clipped = (clip: (typeof parts)[number]["clip"], paint: () => void) => {
    if (!clip) return paint()

    context.save()
    context.setTransform(1, 0, 0, 1, 0, 0)
    context.beginPath()
    context.rect(
      clip.left,
      clip.top,
      Math.min(clip.right, context.canvas.width) - clip.left,
      Math.min(clip.bottom, context.canvas.height) - clip.top
    )
    context.clip()
    paint()
    context.restore()
  }

  parts.forEach(({ tile, at, clip }) => {
    const list = tiled
      ? { ...tile.list, commands: tile.list.commands.filter((command) => command.op !== "text") }
      : tile.list

    clipped(clip, () => paintDisplayList(painter, list, ratio, at))
  })
  // Text clips can span a merged range beyond its tile. Composite it after all tile clears and backgrounds.
  if (text && textContext)
    parts.forEach(({ tile, at, clip }) => {
      textContext.reset()
      paintDisplayList(
        textContext as unknown as CanvasRenderingContext2D,
        {
          ...tile.list,
          width: frame.viewport.width + frame.behind.x - tile.x,
          height: frame.viewport.height + frame.behind.y - tile.y,
          commands: tile.list.commands.filter((command) => command.op === "text"),
        },
        ratio,
        at
      )
      clipped(clip, () => context.drawImage(text, 0, 0))
    })
}

/** A side's frozen pane, drawn where it is, and the cells past it, drawn `behind` further on. */
function bands(panes: number, behind: number) {
  return panes > 0 && behind > 0
    ? [
        { start: 0, end: panes, shift: 0 },
        { start: panes, end: Infinity, shift: behind },
      ]
    : [{ start: 0, end: Infinity, shift: behind }]
}

/**
 * A frame split into `split` tiles a side, each under the engine's cap. A tile past the first along an axis asks for
 * the frozen panes too, as every viewport has them, so the cells past them start just before its seam.
 */
function tiled(
  workbook: WorkbookHandle,
  viewport: SheetViewport,
  panes: { readonly width: number; readonly height: number },
  split: number
): Tile[] | undefined {
  const columns = segments(viewport.width, panes.width, split)
  const rows = segments(viewport.height, panes.height, split)
  const tiles: Tile[] = []

  const complete = rows.every((row) =>
    columns.every((column) => {
      const x = column.start === 0 ? 0 : column.start - seamOverlap - panes.width
      const y = row.start === 0 ? 0 : row.start - seamOverlap - panes.height
      // A tile but the last along an axis reaches past its end, which the next tile paints over.
      const right = column.end === viewport.width ? column.end : column.end + seamOverlap
      const bottom = row.end === viewport.height ? row.end : row.end + seamOverlap

      const list = untruncated(workbook, {
        x: viewport.x + x,
        y: viewport.y + y,
        width: right - x,
        height: bottom - y,
      })

      if (list) tiles.push({ list, x, y, clipX: column.start, clipY: row.start })

      return !!list
    })
  )

  if (complete) return tiles

  if (split >= maxSplit) return undefined

  return tiled(workbook, viewport, panes, split + 1)
}

/** A viewport's display list, or undefined where the engine refuses it or cuts it short at its cell limit. */
function untruncated(workbook: WorkbookHandle, viewport: SheetViewport) {
  const list = attempt(() => workbook.displayList(viewport))

  return list?.truncated ? undefined : list
}

/** Even spans of a side, the first holding the frozen panes whole; a seam inside them is dropped. */
function segments(size: number, panes: number, split: number) {
  const starts = Array.from({ length: split }, (_, part) => Math.round((part * size) / split)).filter(
    (start, part) => part === 0 || (start >= panes + seamOverlap && start < size)
  )

  return starts.map((start, part) => ({ start, end: starts[part + 1] ?? size }))
}

type Opened = {
  readonly workbook: WorkbookHandle
  /** The active sheet's metadata; the engine draws only the active sheet. */
  info: SheetInfo
  /** Where each sheet's last cell ends, by sheet and frozen panes' size; measured once, as it costs a frame. */
  readonly ends: Map<string, { readonly x: number; readonly y: number } | undefined>
  /** The one canvas every frame paints on and hands over as a bitmap. */
  readonly surface: OffscreenCanvas
  readonly view: WorkbookView
}

/** The workbook this worker opened, once it has. */
type State = { opened: Opened | undefined }

const state: State = { opened: undefined }

const loadFonts = sheetFonts()

serveWorker<SheetMethods>({
  open: async (input) => {
    if (state.opened) throw new Error("The worker already holds a workbook")

    await initWasm()

    const workbook = openWorkbook(new Uint8Array(input.bytes))
    const info = workbook.sheetInfo()

    state.opened = {
      workbook,
      info,
      ends: new Map(),
      surface: new OffscreenCanvas(1, 1),
      view: input.view,
    }

    const tabs = visibleTabs(workbook, info)
    // A workbook saved on a hidden sheet opens on the first visible one, as Excel does.
    const first = tabs.find((tab) => tab.index === info.activeSheet) ?? tabs[0]

    if (!first) return undefined

    return { tabs, layout: show(state.opened, first.index) }
  },
  show: (input) => {
    const opened = required()
    const current = opened.info.activeSheet
    const layout = attempt(() => show(opened, input.sheet))

    if (layout) return layout

    // One sheet that fails to open leaves the others readable: go back to the sheet on show.
    attempt(() => show(opened, current))

    throw new Error(`Sheet ${input.sheet} could not open`)
  },
  resize: (input) => {
    const opened = active(input.sheet)
    if (
      !Number.isInteger(input.index) ||
      input.index < 0 ||
      input.index > (input.axis === "row" ? lastCell.row : lastCell.col) ||
      !Number.isFinite(input.delta)
    )
      throw new Error("Invalid track resize")
    const rect = opened.workbook.cellRect(
      input.sheet,
      input.axis === "row" ? input.index : 0,
      input.axis === "column" ? input.index : 0
    )
    const column = input.axis === "column"
    const digitWidth = opened.view.digitWidth
    const current = column ? rect.w : rect.h
    const maximum = column ? maximumColumnWidth * digitWidth : maximumRowHeight
    const target = current + input.delta
    const size = Math.max(minimumTrackSize, Math.min(maximum, column ? Math.round(target) : target))
    const operation = column
      ? { type: "setColWidth", sheet: input.sheet, col: input.index, width: size / digitWidth }
      : { type: "setRowHeight", sheet: input.sheet, row: input.index, height: size * 0.75 }
    opened.info = opened.workbook.applyOps([operation]).sheetInfo
    opened.ends.clear()
    const { chartWidth, chartHeight } = layout(opened.workbook, input.sheet)
    return { info: opened.info, chartWidth, chartHeight }
  },
  frame: async (input) => {
    const opened = active(input.sheet)
    const frozen = { rows: opened.info.frozenRows, cols: opened.info.frozenCols }
    const viewport = { x: input.x, y: input.y, width: input.width, height: input.height }
    const frame = drawFrame(opened.workbook, viewport, frozen, input.wider)

    if (!frame) return undefined

    const drawn = chartFonts(frame, opened.view.themeFonts)

    await loadFonts(drawn.tiles.map((tile) => tile.list))

    const surface = opened.surface
    const width = Math.ceil(input.offset.x + drawn.viewport.width * input.ratio)
    const height = Math.ceil(input.offset.y + drawn.viewport.height * input.ratio)

    if (surface.width !== width) surface.width = width

    if (surface.height !== height) surface.height = height

    const context = surface.getContext("2d")

    if (!context) return undefined

    paintFrame(context, drawn, { ratio: input.ratio, origin: input.offset })

    const bitmap = surface.transferToImageBitmap()
    const grid = drawn.list.grid
    const panes = frozenSize(grid, frozen)

    return new Transfer(
      {
        bitmap,
        viewport: drawn.viewport,
        grid,
        hyperlinks: drawn.list.hyperlinks ?? [],
        frozen: panes,
        end: end(opened, input.sheet, panes),
      },
      [bitmap]
    )
  },
  position: (input) => {
    const workbook = required().workbook
    const cell = input.cell
    const start = attempt(() => workbook.cellPosition(input.sheet, cell.row, cell.col))

    const next = attempt(() =>
      workbook.cellPosition(
        input.sheet,
        Math.min(cell.row + 1, lastCell.row),
        Math.min(cell.col + 1, lastCell.col)
      )
    )

    return start && next ? { start, next } : undefined
  },
  cells: (input) => {
    const cells = read(required(), input.sheet, input.range)
    const range = input.range

    return Array.from({ length: range.bottom - range.top + 1 }, (_, row) =>
      Array.from({ length: range.right - range.left + 1 }, (_, col) => cells?.[row]?.[col]?.displayText ?? "")
    )
  },
  // Copies the cells as they show, which is what a reader expects to paste, not the formulas behind them.
  copy: (input) => {
    const cells = read(required(), input.sheet, input.range)

    if (!cells) return undefined

    return toTsv(
      cells.map((row) =>
        row.map((cell) => ({
          input: cell.displayText,
          isFormula: cell.value.kind === "number" && isSignedNumberDisplay(cell.displayText),
        }))
      )
    )
  },
})

function required() {
  if (!state.opened) throw new Error("The worker holds no workbook")

  return state.opened
}

/** The workbook with `sheet` active, as a frame from a grid that has since given way to another sheet may ask. */
function active(sheet: number) {
  const opened = required()

  if (opened.info.activeSheet !== sheet) show(opened, sheet)

  return opened
}

/** Makes a sheet the active one and reads what its grid needs. */
function show(opened: Opened, sheet: number): SheetLayout {
  opened.workbook.setActiveSheet(sheet)
  opened.info = opened.workbook.sheetInfo()

  return { info: opened.info, ...layout(opened.workbook, sheet) }
}

/**
 * The used range, the merged cells, the hidden rows and columns, and how far the charts reach, from one export of the
 * sheet's metadata. One cell is enough: the lists before the cells are complete however soon the export stops.
 */
function layout(workbook: WorkbookHandle, sheet: number) {
  const result = attempt(() =>
    workbook.exportStructured({
      scope: [{ sheet, range: "A1:XFD1048576" }],
      maxCells: 1,
      includeDefinedNames: false,
    })
  )

  const exported = result?.ok ? result.content.sheets[0] : undefined

  const charts = (exported?.objects ?? [])
    .filter((object) => object.kind === "chart" && !object.hidden)
    .flatMap((object) => (object.anchor ? anchorRange(object.anchor) : []))
    // The corner cell holds the chart's edge somewhere inside it, so the cell past it bounds the chart.
    .flatMap((range) => {
      const corner = attempt(() =>
        workbook.cellPosition(
          sheet,
          Math.min(range.bottom + 1, lastCell.row),
          Math.min(range.right + 1, lastCell.col)
        )
      )

      return corner ? [corner] : []
    })

  return {
    used: exported?.usedRange ? parseRange(exported.usedRange) : undefined,
    merges: (exported?.merges ?? []).flatMap((merge) => anchorRange(merge.anchor)),
    hidden: {
      rows: parseSpans(exported?.hiddenRows ?? [], "rows"),
      columns: parseSpans(exported?.hiddenColumns ?? [], "columns"),
    },
    chartWidth: Math.max(0, ...charts.map((corner) => corner.x)),
    chartHeight: Math.max(0, ...charts.map((corner) => corner.y)),
  }
}

/** Where the sheet's last cell ends, past the frozen panes. A viewport past it makes the engine throw. */
function end(opened: Opened, sheet: number, frozen: { readonly width: number; readonly height: number }) {
  const key = `${sheet}:${frozen.width}:${frozen.height}`

  if (opened.ends.has(key)) return opened.ends.get(key)

  const measured = measureEnd(opened.workbook, sheet, frozen)

  opened.ends.set(key, measured)

  return measured
}

function measureEnd(
  workbook: WorkbookHandle,
  sheet: number,
  frozen: { readonly width: number; readonly height: number }
) {
  const last = attempt(() => workbook.cellPosition(sheet, lastCell.row, lastCell.col))

  if (!last) return undefined

  // A viewport one pixel past the frozen panes, on the last cell, reports where that cell ends.
  const grid = attempt(
    () =>
      workbook.displayList({
        x: last.x,
        y: last.y,
        width: frozen.width + 1,
        height: frozen.height + 1,
      }).grid
  )

  // The engine works in single precision there, so stay a little short of the edge.
  const margin = 2

  return {
    x:
      last.x +
      Math.max(0, (grid ? (grid.colOffsets[grid.colOffsets.length - 1] ?? 0) : 0) - frozen.width) -
      margin,
    y:
      last.y +
      Math.max(0, (grid ? (grid.rowOffsets[grid.rowOffsets.length - 1] ?? 0) : 0) - frozen.height) -
      margin,
  }
}

/** The cells of a range on a sheet as the engine reads them, row by row; undefined when it cannot. */
function read(opened: Opened, sheet: number, range: CellRange) {
  if ((range.bottom - range.top + 1) * (range.right - range.left + 1) > 200_000) return undefined
  const target: XlsxRangeTarget = {
    sheetId: opened.info.sheetIds[sheet]!,
    range: {
      kind: "rowCol",
      start: { row: range.top, col: range.left },
      end: { row: range.bottom, col: range.right },
    },
  }

  const result = attempt(() => opened.workbook.readCells({ ranges: [target] }))

  return result?.ok ? result.ranges[0]?.cells : undefined
}

/** The workbook's sheets but its hidden and very hidden ones, which Excel lists only to unhide. */
function visibleTabs(workbook: WorkbookHandle, info: SheetInfo): SheetTab[] {
  const names = info.sheetNames

  const result = attempt(() =>
    workbook.exportStructured({
      includeHiddenSheets: true,
      includeDefinedNames: false,
      scope: names.map((_, sheet) => ({ sheet, range: "A1" })),
    })
  )

  const hidden = new Set(
    (result?.ok ? result.content.sheets : [])
      .filter((sheet) => sheet.visibility === "hidden" || sheet.visibility === "veryHidden")
      .flatMap((sheet) => (sheet.anchor.kind === "sheet" ? [sheet.anchor.sheet.index] : []))
  )

  return names.flatMap((name, index) => (hidden.has(index) ? [] : [{ index, name }]))
}
