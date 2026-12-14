"use client"

import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react"
import { XMLParser, XMLValidator } from "fast-xml-parser"
import { ScanLine } from "lucide-react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { cn } from "@/lib/utils"
import {
  ViewerEmpty,
  ViewerError,
  ViewerLoading,
  ViewerNotice,
  ViewerSubheader,
  ViewerZoomControls,
} from "@/features/workspace/preview/viewer-chrome"

export interface DrawioPoint {
  x: number
  y: number
}

interface Bounds extends DrawioPoint {
  width: number
  height: number
}

type Style = Record<string, string>

export interface DrawioVertex extends Bounds {
  id: string
  label: string
  style: Style
}

export interface DrawioEdge {
  id: string
  source?: string
  target?: string
  sourcePoint?: DrawioPoint
  targetPoint?: DrawioPoint
  waypoints: DrawioPoint[]
  label: string
  style: Style
}

export interface DrawioPage {
  id: string
  name: string
  vertices: DrawioVertex[]
  edges: DrawioEdge[]
  bounds: Bounds
}

interface XmlPoint {
  "@_as"?: string
  "@_x"?: string
  "@_y"?: string
}

interface XmlGeometry extends XmlPoint {
  "@_width"?: string
  "@_height"?: string
  "@_relative"?: string
  mxPoint?: XmlPoint[]
  Array?: { "@_as"?: string; mxPoint?: XmlPoint[] }[]
}

interface XmlCell {
  "@_id"?: string
  "@_value"?: string
  "@_parent"?: string
  "@_source"?: string
  "@_target"?: string
  "@_style"?: string
  "@_vertex"?: string
  "@_edge"?: string
  mxGeometry?: XmlGeometry
}

interface XmlObject {
  "@_id"?: string
  "@_label"?: string
  mxCell?: XmlCell[]
}

interface XmlModel {
  root?: { mxCell?: XmlCell[]; object?: XmlObject[]; UserObject?: XmlObject[] }
}

interface XmlDiagram {
  "@_id"?: string
  "@_name"?: string
  "#text"?: string
  mxGraphModel?: XmlModel
}

interface XmlDocument {
  mxfile?: { diagram?: (XmlDiagram | string)[] }
  mxGraphModel?: XmlModel
}

const arrayTags = new Set(["diagram", "mxCell", "mxPoint", "object", "UserObject", "Array"])
const parser = new XMLParser({
  ignoreAttributes: false,
  parseTagValue: false,
  isArray: (name) => arrayTags.has(name),
})

const entities: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  quot: '"',
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  bull: "•",
  middot: "·",
  copy: "©",
  reg: "®",
  trade: "™",
}

function cleanLabel(value = "", html = false) {
  const plain =
    html || /<\/?(?:div|p|br|span|b|i|font|strong|em|ul|li)\b/i.test(value)
      ? value.replace(/<br\b[^>]*\/?>|<\/(?:div|p|li|tr|h[1-6])\s*>/gi, "\n").replace(/<[^>]*>/g, "")
      : value
  return plain
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
      if (entity[0] !== "#") return Object.hasOwn(entities, entity) ? entities[entity] : match
      const code = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1))
      return code <= 0x10ffff ? String.fromCodePoint(code) : match
    })
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim()
}

function parseStyle(style = ""): Style {
  return Object.fromEntries(
    style
      .split(";")
      .filter(Boolean)
      .map((entry) => {
        const equal = entry.indexOf("=")
        return equal === -1
          ? [entry.trim(), "1"]
          : [entry.slice(0, equal).trim(), entry.slice(equal + 1).trim()]
      })
  )
}

function number(value?: string) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function point(value: XmlPoint): DrawioPoint {
  return { x: number(value["@_x"]), y: number(value["@_y"]) }
}

function getBounds(vertices: DrawioVertex[], edges: DrawioEdge[]): Bounds {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  function include({ x, y }: DrawioPoint) {
    minX = Math.min(minX, x)
    minY = Math.min(minY, y)
    maxX = Math.max(maxX, x)
    maxY = Math.max(maxY, y)
  }
  for (const vertex of vertices) {
    include(vertex)
    include({ x: vertex.x + vertex.width, y: vertex.y + vertex.height })
  }
  for (const edge of edges) {
    if (edge.sourcePoint) include(edge.sourcePoint)
    if (edge.targetPoint) include(edge.targetPoint)
    edge.waypoints.forEach(include)
  }
  return Number.isFinite(minX)
    ? { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) }
    : { x: 0, y: 0, width: 1, height: 1 }
}

function parsePage(model: XmlModel, id: string, name: string): DrawioPage {
  const root = model.root
  if (root === undefined) throw new Error("A Draw.io page is missing its graph root.")
  const cells = [...(root.mxCell ?? [])]
  for (const object of [...(root.object ?? []), ...(root.UserObject ?? [])]) {
    for (const cell of object.mxCell ?? []) {
      cells.push({
        ...cell,
        "@_id": object["@_id"] ?? cell["@_id"],
        "@_value": object["@_label"] ?? cell["@_value"],
      })
    }
  }

  const byId = new Map(cells.map((cell) => [cell["@_id"], cell]))
  function parentOrigin(cell: XmlCell): DrawioPoint {
    let x = 0
    let y = 0
    let parentId = cell["@_parent"]
    const seen = new Set([cell["@_id"]])
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId)
      const parent = byId.get(parentId)
      if (!parent) break
      const geometry = parent.mxGeometry
      if (geometry) {
        x += number(geometry["@_x"])
        y += number(geometry["@_y"])
      }
      parentId = parent["@_parent"]
    }
    return { x, y }
  }

  const vertices: DrawioVertex[] = []
  const edges: DrawioEdge[] = []
  for (const [index, cell] of cells.entries()) {
    const geometry = cell.mxGeometry
    if (cell["@_vertex"] !== "1" && cell["@_edge"] !== "1") continue
    const style = parseStyle(cell["@_style"])
    const common = {
      id: cell["@_id"] ?? `cell-${index + 1}`,
      label: cleanLabel(cell["@_value"], style.html === "1"),
      style,
    }
    const origin = parentOrigin(cell)
    const absolutePoint = (value: XmlPoint) => {
      const { x, y } = point(value)
      return { x: x + origin.x, y: y + origin.y }
    }
    if (cell["@_vertex"] === "1" && geometry) {
      const parentGeometry = byId.get(cell["@_parent"])?.mxGeometry
      const position = absolutePoint(geometry)
      if (geometry["@_relative"] === "1" && parentGeometry) {
        position.x = origin.x + number(geometry["@_x"]) * number(parentGeometry["@_width"])
        position.y = origin.y + number(geometry["@_y"]) * number(parentGeometry["@_height"])
        const offset = geometry.mxPoint?.find((entry) => entry["@_as"] === "offset")
        if (offset) {
          position.x += number(offset["@_x"])
          position.y += number(offset["@_y"])
        }
      }
      vertices.push({
        ...common,
        ...position,
        width: Math.max(0, number(geometry["@_width"])),
        height: Math.max(0, number(geometry["@_height"])),
      })
    } else if (cell["@_edge"] === "1") {
      const sourcePoint = geometry?.mxPoint?.find((entry) => entry["@_as"] === "sourcePoint")
      const targetPoint = geometry?.mxPoint?.find((entry) => entry["@_as"] === "targetPoint")
      const waypoints = geometry?.Array?.find((entry) => entry["@_as"] === "points")?.mxPoint ?? []
      edges.push({
        ...common,
        source: cell["@_source"],
        target: cell["@_target"],
        sourcePoint: sourcePoint && absolutePoint(sourcePoint),
        targetPoint: targetPoint && absolutePoint(targetPoint),
        waypoints: waypoints.map(absolutePoint),
      })
    }
  }
  return { id, name, vertices, edges, bounds: getBounds(vertices, edges) }
}

function parseXml(content: string): XmlDocument {
  if (/<!DOCTYPE/i.test(content) || XMLValidator.validate(content) !== true) {
    throw new Error("The file does not contain valid Draw.io XML.")
  }
  return parser.parse(content) as XmlDocument
}

async function decompressDiagram(content: string): Promise<XmlModel> {
  const bytes = Uint8Array.from(atob(content.replace(/\s/g, "")), (char) => char.charCodeAt(0))
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"))
  const encoded = await new Response(stream).text()
  const { mxGraphModel } = parseXml(decodeURIComponent(encoded))
  if (!mxGraphModel) throw new Error("The compressed Draw.io page has no graph model.")
  return mxGraphModel
}

export async function parseDrawioXml(content: string): Promise<DrawioPage[]> {
  const document = parseXml(content)
  if (document.mxGraphModel) return [parsePage(document.mxGraphModel, "page-1", "Page 1")]
  const diagrams = document.mxfile?.diagram
  if (!diagrams?.length) throw new Error("The Draw.io file contains no diagram pages.")
  return Promise.all(
    diagrams.map(async (diagram, index) => {
      const id = `page-${index + 1}`
      const name = `Page ${index + 1}`
      if (typeof diagram === "string") return parsePage(await decompressDiagram(diagram), id, name)
      const pageName = diagram["@_name"] || name
      try {
        const model = diagram.mxGraphModel ?? (await decompressDiagram(diagram["#text"] ?? ""))
        return parsePage(model, diagram["@_id"] || id, pageName)
      } catch (error) {
        throw new Error(`Unable to read Draw.io page “${pageName}”.`, { cause: error })
      }
    })
  )
}

const origin = { x: 0, y: 0 }
const defaultFill = "hsl(var(--background))"
const defaultStroke = "hsl(var(--muted-foreground))"
const defaultText = "hsl(var(--foreground))"

function color(value: string | undefined, fallback: string) {
  return value && value !== "default" && /^(#[\da-f]{3,8}|[a-z]+)$/i.test(value) ? value : fallback
}

function positiveNumber(value: string | undefined, fallback: number) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

function shapeOf(style: DrawioVertex["style"]) {
  if (style.shape) return style.shape
  if (style.ellipse === "1") return "ellipse"
  if (style.rhombus === "1") return "rhombus"
  if (style.text === "1") return "text"
  return "rectangle"
}

function Label({
  label,
  x,
  y,
  style,
  outlined = false,
}: DrawioPoint & {
  label: string
  style: DrawioVertex["style"]
  outlined?: boolean
}) {
  if (!label) return null
  const fontSize = positiveNumber(style.fontSize, 12)
  const fontStyle = Number(style.fontStyle)
  const lines = label.split("\n")
  return (
    <text
      x={x}
      y={y}
      fill={color(style.fontColor, defaultText)}
      fontSize={fontSize}
      fontWeight={fontStyle & 1 ? "bold" : undefined}
      fontStyle={fontStyle & 2 ? "italic" : undefined}
      textDecoration={
        [fontStyle & 4 ? "underline" : "", fontStyle & 8 ? "line-through" : ""].filter(Boolean).join(" ") ||
        undefined
      }
      textAnchor={style.align === "left" ? "start" : style.align === "right" ? "end" : "middle"}
      dominantBaseline="central"
      stroke={outlined ? defaultFill : undefined}
      strokeWidth={outlined ? 3 : undefined}
      paintOrder={outlined ? "stroke" : undefined}
    >
      {lines.map((line, index) => (
        <tspan key={index} x={x} y={y + (index - (lines.length - 1) / 2) * fontSize * 1.2}>
          {line}
        </tspan>
      ))}
    </text>
  )
}

function Vertex({ vertex }: { vertex: DrawioVertex }) {
  const { x, y, width, height, label, style } = vertex
  const shape = shapeOf(style)
  const textOnly = shape === "text" || shape === "group"
  const centerX = width / 2
  const centerY = height / 2
  const stroke = color(style.strokeColor, textOnly ? "none" : defaultStroke)
  const fill = color(style.fillColor, textOnly ? "none" : defaultFill)
  const radius = Math.min(12, width / 5, height / 5)
  const cylinderTop = Math.min(height / 4, 12)

  return (
    <g transform={`translate(${x} ${y})`}>
      <g
        fill={fill}
        stroke={stroke}
        strokeWidth={positiveNumber(style.strokeWidth, 1)}
        strokeDasharray={style.dashed === "1" ? "5 4" : undefined}
      >
        {shape === "ellipse" ? (
          <ellipse cx={centerX} cy={centerY} rx={centerX} ry={centerY} />
        ) : shape === "rhombus" || shape === "diamond" ? (
          <polygon points={`${centerX},0 ${width},${centerY} ${centerX},${height} 0,${centerY}`} />
        ) : shape.startsWith("cylinder") ? (
          <>
            <path
              d={`M 0 ${cylinderTop} A ${centerX} ${cylinderTop} 0 0 1 ${width} ${cylinderTop} V ${height - cylinderTop} A ${centerX} ${cylinderTop} 0 0 1 0 ${height - cylinderTop} Z`}
            />
            <path
              fill="none"
              d={`M 0 ${cylinderTop} A ${centerX} ${cylinderTop} 0 0 0 ${width} ${cylinderTop}`}
            />
          </>
        ) : (
          <rect width={width} height={height} rx={style.rounded === "1" ? radius : undefined} />
        )}
      </g>
      <Label
        label={label}
        style={style}
        x={style.align === "left" ? 4 : style.align === "right" ? width - 4 : centerX}
        y={labelY(label, height, style)}
      />
    </g>
  )
}

function labelY(label: string, height: number, style: DrawioVertex["style"]) {
  const halfTextHeight = label.split("\n").length * positiveNumber(style.fontSize, 12) * 0.6
  if (style.verticalAlign === "top") return halfTextHeight + 2
  if (style.verticalAlign === "bottom") return height - halfTextHeight - 2
  return height / 2
}

function center(vertex?: DrawioVertex): DrawioPoint | undefined {
  return vertex && { x: vertex.x + vertex.width / 2, y: vertex.y + vertex.height / 2 }
}

function attachment(
  vertex: DrawioVertex,
  toward: DrawioPoint,
  edge: DrawioEdge,
  end: "entry" | "exit"
): DrawioPoint {
  const x = Number(edge.style[`${end}X`])
  const y = Number(edge.style[`${end}Y`])
  if (Number.isFinite(x) && Number.isFinite(y)) {
    return { x: vertex.x + vertex.width * x, y: vertex.y + vertex.height * y }
  }
  const halfWidth = vertex.width / 2
  const halfHeight = vertex.height / 2
  const cx = vertex.x + halfWidth
  const cy = vertex.y + halfHeight
  if (!halfWidth || !halfHeight) return { x: cx, y: cy }
  const dx = (toward.x - cx) / halfWidth
  const dy = (toward.y - cy) / halfHeight
  const shape = shapeOf(vertex.style)
  const distance =
    shape === "ellipse"
      ? Math.hypot(dx, dy)
      : shape === "rhombus" || shape === "diamond"
        ? Math.abs(dx) + Math.abs(dy)
        : Math.max(Math.abs(dx), Math.abs(dy))
  return distance
    ? { x: cx + (dx * halfWidth) / distance, y: cy + (dy * halfHeight) / distance }
    : { x: cx, y: cy }
}

function midpoint(points: DrawioPoint[]) {
  const segments = points
    .slice(1)
    .map((point, index) => Math.hypot(point.x - points[index].x, point.y - points[index].y))
  let remaining = segments.reduce((total, length) => total + length, 0) / 2
  for (const [index, length] of segments.entries()) {
    if (length > 0 && remaining <= length) {
      const start = points[index]
      const end = points[index + 1]
      return {
        x: start.x + ((end.x - start.x) * remaining) / length,
        y: start.y + ((end.y - start.y) * remaining) / length,
      }
    }
    remaining -= length
  }
  return points[0]
}

function Arrow({
  kind,
  tip,
  from,
  stroke,
  width,
}: {
  kind: string
  tip: DrawioPoint
  from: DrawioPoint
  stroke: string
  width: number
}) {
  if (kind === "none" || (tip.x === from.x && tip.y === from.y)) return null
  const angle = (Math.atan2(tip.y - from.y, tip.x - from.x) * 180) / Math.PI
  const scale = Math.max(1, width)
  return (
    <g
      transform={`translate(${tip.x} ${tip.y}) rotate(${angle}) scale(${scale})`}
      stroke={stroke}
      strokeLinejoin="round"
    >
      {kind.startsWith("open") ? (
        <path d="M -8 -4 L 0 0 L -8 4" fill="none" />
      ) : kind.startsWith("diamond") ? (
        <path d="M 0 0 L -5 -4 L -10 0 L -5 4 Z" fill={kind === "diamondThin" ? defaultFill : stroke} />
      ) : kind === "oval" ? (
        <circle cx="-4" r="4" fill={stroke} />
      ) : (
        <path d="M 0 0 L -8 -4 L -8 4 Z" fill={stroke} />
      )}
    </g>
  )
}

function Edge({ edge, vertices }: { edge: DrawioEdge; vertices: Map<string, DrawioVertex> }) {
  const source = edge.source ? vertices.get(edge.source) : undefined
  const target = edge.target ? vertices.get(edge.target) : undefined
  const start = edge.sourcePoint ?? center(source)
  const end = edge.targetPoint ?? center(target)
  if (!start || !end) return null
  const { style, waypoints } = edge
  const from = source ? attachment(source, waypoints[0] ?? end, edge, "exit") : start
  const to = target ? attachment(target, waypoints.at(-1) ?? start, edge, "entry") : end
  const points = [from, ...waypoints, to]
  const stroke = color(style.strokeColor, defaultStroke)
  const width = positiveNumber(style.strokeWidth, 1)
  return (
    <g>
      <polyline
        points={points.map(({ x, y }) => `${x},${y}`).join(" ")}
        fill="none"
        stroke={stroke}
        strokeWidth={width}
        strokeDasharray={style.dashed === "1" ? "5 4" : undefined}
      />
      <Arrow kind={style.startArrow || "none"} tip={from} from={points[1]} stroke={stroke} width={width} />
      <Arrow
        kind={style.endArrow || "classic"}
        tip={to}
        from={points[points.length - 2]}
        stroke={stroke}
        width={width}
      />
      <Label label={edge.label} {...midpoint(points)} style={style} outlined />
    </g>
  )
}

function DiagramCanvas({ page, onFullscreen }: { page: DrawioPage; onFullscreen?: () => void }) {
  const [zoom, setZoom] = useState(1)
  const [position, setPosition] = useState(origin)
  const drag = useRef<{ x: number; y: number; pointerId: number } | null>(null)
  const vertices = useMemo(() => new Map(page.vertices.map((vertex) => [vertex.id, vertex])), [page.vertices])
  const { x, y, width, height } = page.bounds
  const hasContent = page.vertices.length > 0 || page.edges.length > 0

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = {
      x: event.clientX - position.x,
      y: event.clientY - position.y,
      pointerId: event.pointerId,
    }
  }

  return (
    <>
      <ViewerSubheader
        left={<span className="truncate font-medium text-foreground">{page.name}</span>}
        right={
          hasContent && (
            <>
              <button
                type="button"
                title="Fit to view"
                aria-label="Fit to view"
                className="inline-flex h-6 w-6 items-center justify-center rounded hover:bg-accent hover:text-foreground"
                onClick={() => {
                  setZoom(1)
                  setPosition(origin)
                }}
              >
                <ScanLine className="h-3.5 w-3.5" />
              </button>
              <ViewerZoomControls
                zoom={zoom}
                onZoomIn={() => setZoom((value) => Math.min(4, value * 1.25))}
                onZoomOut={() => setZoom((value) => Math.max(0.25, value / 1.25))}
                onFullscreen={onFullscreen}
              />
            </>
          )
        }
      />
      {hasContent ? (
        <div
          className="relative min-h-0 flex-1 touch-none cursor-grab select-none overflow-hidden bg-muted/20 active:cursor-grabbing"
          onPointerDown={startDrag}
          onPointerMove={(event) => {
            if (drag.current?.pointerId === event.pointerId) {
              setPosition({ x: event.clientX - drag.current.x, y: event.clientY - drag.current.y })
            }
          }}
          onLostPointerCapture={() => {
            drag.current = null
          }}
        >
          <svg
            role="img"
            aria-label={page.name}
            viewBox={`${x - 24} ${y - 24} ${width + 48} ${height + 48}`}
            className="pointer-events-none absolute inset-0 h-full w-full"
            style={{ transform: `translate(${position.x}px, ${position.y}px) scale(${zoom})` }}
          >
            {page.vertices.map((vertex) => (
              <Vertex key={vertex.id} vertex={vertex} />
            ))}
            {page.edges.map((edge) => (
              <Edge key={edge.id} edge={edge} vertices={vertices} />
            ))}
          </svg>
        </div>
      ) : (
        <ViewerEmpty title="This diagram page is empty" />
      )}
    </>
  )
}

export function DrawioFileViewer({
  name,
  content,
  truncated,
}: {
  name: string
  content: string
  truncated?: boolean
}) {
  const [parsed, setParsed] = useState<{ content: string; pages?: DrawioPage[]; error?: string }>()
  const [selected, setSelected] = useState(0)
  const [fullscreen, setFullscreen] = useState(false)
  const current = parsed?.content === content ? parsed : undefined
  const pages = current?.pages
  const page = pages?.[selected] ?? pages?.[0]

  useEffect(() => {
    let active = true
    void parseDrawioXml(content).then(
      (pages) => {
        if (active) {
          setParsed({ content, pages })
          setSelected(0)
        }
      },
      (error: unknown) => {
        if (active)
          setParsed({
            content,
            error: error instanceof Error ? error.message : "Unable to read the Draw.io diagram.",
          })
      }
    )
    return () => {
      active = false
    }
  }, [content])

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      {truncated && <ViewerNotice>This preview contains only part of the file.</ViewerNotice>}
      {page ? (
        <>
          {pages && pages.length > 1 && (
            <div
              role="group"
              aria-label="Diagram pages"
              className="flex shrink-0 gap-1 overflow-x-auto border-b border-border/60 px-2 py-1"
            >
              {pages.map((entry, index) => (
                <button
                  key={index}
                  type="button"
                  aria-pressed={index === selected}
                  onClick={() => setSelected(index)}
                  className={cn(
                    "shrink-0 rounded px-2 py-1 text-xs hover:bg-accent",
                    index === selected ? "bg-accent font-medium text-foreground" : "text-muted-foreground"
                  )}
                >
                  {entry.name}
                </button>
              ))}
            </div>
          )}
          <DiagramCanvas
            key={`${selected}-${page.id}`}
            page={page}
            onFullscreen={() => setFullscreen(true)}
          />
          <Dialog open={fullscreen} onOpenChange={setFullscreen}>
            <DialogContent
              aria-describedby={undefined}
              className="flex h-[95vh] w-[96vw] max-w-none flex-col gap-0 overflow-hidden p-0"
            >
              <DialogTitle className="truncate px-3 py-3 pr-10 text-sm">{name}</DialogTitle>
              <DiagramCanvas page={page} />
            </DialogContent>
          </Dialog>
        </>
      ) : current?.error ? (
        <ViewerError message={current.error} />
      ) : (
        <ViewerLoading label="Reading Draw.io diagram…" />
      )}
    </div>
  )
}

export default DrawioFileViewer
