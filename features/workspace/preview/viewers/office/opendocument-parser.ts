import { XMLParser, XMLValidator } from "fast-xml-parser"
import JSZip from "jszip"

type XmlNode = Record<string, XmlNode[] | Record<string, string> | string>

export type OpenDocumentRun = {
  text: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
}

export type OpenDocumentBlock =
  | { type: "heading"; level: number; runs: OpenDocumentRun[] }
  | { type: "paragraph"; runs: OpenDocumentRun[] }
  | {
      type: "list"
      ordered: boolean
      marker?: "a" | "A" | "i" | "I"
      start?: number
      items: OpenDocumentBlock[][]
    }
  | { type: "table"; rows: string[][]; truncated?: boolean; spans?: Record<string, [number, number]> }
  | { type: "image"; src: string; alt: string }

export type OpenDocumentSlide = {
  index: number
  name: string
  title?: string
  blocks: OpenDocumentBlock[]
  images: string[]
  notes?: string
}

const maxRows = 1000
const maxColumns = 100
const imageTypes: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  bmp: "image/bmp",
  webp: "image/webp",
  svg: "image/svg+xml",
}

function tag(node: XmlNode) {
  return Object.keys(node).find((key) => key !== ":@") ?? ""
}

function children(node: XmlNode) {
  const value = node[tag(node)]
  return Array.isArray(value) ? value : []
}

function attr(node: XmlNode, name: string) {
  const attrs = node[":@"]
  return attrs && typeof attrs === "object" && !Array.isArray(attrs) ? attrs[name] : undefined
}

function* descendants(nodes: XmlNode[], name: string): Generator<XmlNode> {
  for (const node of nodes) {
    if (tag(node) === name) yield node
    yield* descendants(children(node), name)
  }
}

function repeated(node: XmlNode, name: string) {
  return Math.max(1, Number.parseInt(attr(node, name) ?? "1", 10) || 1)
}

function parseXml(xml: string): XmlNode[] {
  if (XMLValidator.validate(xml) !== true || /<!DOCTYPE/i.test(xml)) {
    throw new Error("The OpenDocument file contains invalid XML.")
  }
  return new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: "",
    parseTagValue: false,
    trimValues: false,
  }).parse(xml)
}

async function open(bytes: ArrayBuffer | Uint8Array | JSZip, kind: string) {
  const zip = bytes instanceof JSZip ? bytes : await JSZip.loadAsync(bytes)
  const xml = await zip.file("content.xml")?.async("string")
  if (!xml) throw new Error("The OpenDocument file is missing content.xml.")
  const root = parseXml(xml)
  const body = descendants(root, "office:body").next().value
  const content = body && children(body).find((node) => tag(node) === `office:${kind}`)
  if (!content) throw new Error("The OpenDocument content does not match this file type.")
  return { zip, root, nodes: children(content) }
}

function runs(
  nodes: XmlNode[],
  styles: Map<string, Omit<OpenDocumentRun, "text">>,
  inherited = {}
): OpenDocumentRun[] {
  return nodes.flatMap((node): OpenDocumentRun[] => {
    switch (tag(node)) {
      case "#text":
        return [{ ...inherited, text: String(node["#text"]) }]
      case "text:s":
        return [{ ...inherited, text: " ".repeat(Math.min(1000, repeated(node, "text:c"))) }]
      case "text:tab":
        return [{ ...inherited, text: "\t" }]
      case "text:line-break":
        return [{ ...inherited, text: "\n" }]
      case "text:span":
      case "text:a":
        return runs(children(node), styles, {
          ...inherited,
          ...styles.get(attr(node, "text:style-name") ?? ""),
        })
      default:
        return []
    }
  })
}

function text(node: XmlNode) {
  return runs(children(node), new Map())
    .map((run) => run.text)
    .join("")
}

function tableRows(nodes: XmlNode[]): XmlNode[] {
  return nodes.flatMap((node) => {
    const name = tag(node)
    if (name === "table:table-row") return [node]
    if (["table:table-header-rows", "table:table-rows", "table:table-row-group"].includes(name)) {
      return tableRows(children(node))
    }
    return []
  })
}

function readTable(table: XmlNode) {
  const rows: string[][] = []
  const rowNumbers: number[] = []
  let sourceRow = 0
  const hidden = new Set<number>()
  let column = 0
  for (const entry of descendants(children(table), "table:table-column")) {
    const end = Math.min(maxColumns + 1024, column + repeated(entry, "table:number-columns-repeated"))
    if (["collapse", "filter"].includes(attr(entry, "table:visibility") ?? ""))
      for (let i = column; i < end; i++) hidden.add(i)
    column = end
  }
  const spans: Record<string, [number, number]> = {}
  let colCount = 0
  let truncated = false
  for (const row of tableRows(children(table))) {
    const first = sourceRow
    sourceRow += repeated(row, "table:number-rows-repeated")
    if (["collapse", "filter"].includes(attr(row, "table:visibility") ?? "")) continue
    let originalColumn = 0
    const rowRepeat = repeated(row, "table:number-rows-repeated")
    if (rows.length + rowRepeat > maxRows) truncated = true
    if (rows.length === maxRows) break
    const values: string[] = []
    for (const cell of children(row)) {
      const name = tag(cell)
      if (name !== "table:table-cell" && name !== "table:covered-table-cell") continue
      const end = originalColumn + repeated(cell, "table:number-columns-repeated")
      let colRepeat = 0
      while (originalColumn < end && colRepeat <= maxColumns) if (!hidden.has(originalColumn++)) colRepeat++
      if (!colRepeat) continue
      if (values.length + colRepeat > maxColumns) truncated = true
      if (values.length === maxColumns) break
      const display = children(cell)
        .filter((node) => tag(node) === "text:p")
        .map(text)
        .join("\n")
      const value =
        display ||
        [
          "office:string-value",
          "office:date-value",
          "office:time-value",
          "office:boolean-value",
          "office:value",
        ]
          .map((attribute) => attr(cell, attribute))
          .find((entry) => entry !== undefined) ||
        ""
      const count = Math.min(colRepeat, maxColumns - values.length)
      const width = Math.min(maxColumns - values.length, repeated(cell, "table:number-columns-spanned"))
      const height = Math.min(maxRows - rows.length, repeated(cell, "table:number-rows-spanned"))
      if (width > 1 || height > 1) {
        for (let y = 0; y < height; y++)
          for (let x = 0; x < width; x++)
            spans[[rows.length + y, values.length + x].join(":")] = x || y ? [0, 0] : [width, height]
      }
      values.push(...Array<string>(count).fill(value))
    }
    colCount = Math.max(colCount, values.length)
    for (let index = 0; index < rowRepeat && rows.length < maxRows; index++) {
      rows.push([...values])
      rowNumbers.push(first + index + 1)
    }
  }
  return {
    rows,
    colCount,
    truncated,
    ...(rowNumbers.some((number, i) => number !== i + 1) ? { rowNumbers } : {}),
    ...(hidden.size
      ? {
          columns: Array.from({ length: colCount + hidden.size }, (_, i) => i)
            .filter((i) => !hidden.has(i))
            .slice(0, colCount),
        }
      : {}),
    ...(Object.keys(spans).length ? { spans } : {}),
  }
}

async function blockReader(zip: JSZip, root: XmlNode[]) {
  const namedStyles = await zip.file("styles.xml")?.async("string")
  const styleNodes = namedStyles ? [...root, ...parseXml(namedStyles)] : root
  const styles = new Map<string, Omit<OpenDocumentRun, "text">>()
  const listStyles = new Map<string, XmlNode>()
  const parents = new Map<string, string>()
  const hiddenLayers = new Set(
    [...descendants(styleNodes, "draw:layer")]
      .filter((node) => ["none", "printer"].includes(attr(node, "draw:display") ?? ""))
      .map((node) => attr(node, "draw:name"))
      .filter(Boolean)
  )
  for (const style of descendants(styleNodes, "style:style")) {
    const name = attr(style, "style:name")
    const properties = children(style).find((node) => tag(node) === "style:text-properties")
    const parent = attr(style, "style:parent-style-name")
    if (name && parent) parents.set(name, parent)
    if (!name || !properties) continue
    const weight = attr(properties, "fo:font-weight")
    const posture = attr(properties, "fo:font-style")
    const underline = attr(properties, "style:text-underline-style")
    styles.set(name, {
      ...(weight && { bold: weight === "bold" || Number(weight) >= 600 }),
      ...(posture && { italic: posture === "italic" || posture === "oblique" }),
      ...(underline && { underline: underline !== "none" }),
    })
  }
  for (const [name, parent] of parents) {
    let next: string | undefined = parent
    const seen = new Set([name])
    while (next && !seen.has(next)) {
      seen.add(next)
      styles.set(name, { ...styles.get(next), ...styles.get(name) })
      next = parents.get(next)
    }
  }
  for (const list of descendants(styleNodes, "text:list-style")) {
    const name = attr(list, "style:name")
    if (name && children(list).some((node) => tag(node) === "text:list-level-style-number")) {
      listStyles.set(
        name,
        children(list).find((node) => tag(node) === "text:list-level-style-number")!
      )
    }
  }

  const pictures = new Map<string, Promise<string | undefined>>()
  async function image(node: XmlNode) {
    const path = attr(node, "xlink:href")?.replace(/^\.\//, "")
    if (!path?.startsWith("Pictures/")) return
    const mime = imageTypes[path.split(".").pop()?.toLowerCase() ?? ""]
    if (typeof mime !== "string") return
    const pending =
      pictures.get(path) ??
      zip
        .file(path)
        ?.async("base64")
        .then((data) => `data:${mime};base64,${data}`)
    if (pending) pictures.set(path, pending)
    return pending
  }

  async function blocks(nodes: XmlNode[]): Promise<OpenDocumentBlock[]> {
    const result: OpenDocumentBlock[] = []
    for (const node of nodes) {
      const name = tag(node)
      if (hiddenLayers.has(attr(node, "draw:layer") ?? "")) continue
      const inner = children(node)
      const style = attr(node, "text:style-name") ?? ""
      switch (name) {
        case "text:h":
        case "text:p": {
          const content = runs(inner, styles, styles.get(style))
          if (name === "text:h") {
            result.push({
              type: "heading",
              level: Math.min(6, repeated(node, "text:outline-level")),
              runs: content,
            })
          } else if (content.length || !inner.length) {
            result.push({ type: "paragraph", runs: content })
          }
          result.push(...(await blocks(inner)))
          break
        }
        case "text:list": {
          const items = await Promise.all(
            inner.filter((item) => tag(item) === "text:list-item").map((item) => blocks(children(item)))
          )
          const numbering = listStyles.get(style)
          const marker = numbering && attr(numbering, "style:num-format")
          const start = Number(
            attr(inner.find((item) => tag(item) === "text:list-item") ?? {}, "text:start-value") ??
              (numbering && attr(numbering, "text:start-value"))
          )
          result.push({
            type: "list",
            ordered: !!numbering,
            items,
            ...(marker === "i" || marker === "I" || marker === "a" || marker === "A" ? { marker } : {}),
            ...(Number.isSafeInteger(start) && start > 0 ? { start } : {}),
          })
          break
        }
        case "table:table": {
          const { rows, truncated, spans } = readTable(node)
          result.push({
            type: "table",
            rows,
            ...(truncated ? { truncated } : {}),
            ...(spans ? { spans } : {}),
          })
          break
        }
        case "draw:image": {
          const src = await image(node)
          if (src) result.push({ type: "image", src, alt: attr(node, "draw:name") ?? "" })
          break
        }
        case "text:section":
        case "draw:g":
        case "draw:frame":
        case "draw:custom-shape":
        case "draw:text-box":
        case "text:span":
        case "text:a":
          result.push(...(await blocks(inner)))
          break
      }
    }
    return result
  }
  return { blocks, image }
}

export async function parseOdt(bytes: ArrayBuffer | Uint8Array | JSZip) {
  const { zip, root, nodes } = await open(bytes, "text")
  const { blocks } = await blockReader(zip, root)
  return { blocks: await blocks(nodes) }
}

export async function parseOds(bytes: ArrayBuffer | Uint8Array | JSZip) {
  const { nodes } = await open(bytes, "spreadsheet")
  if (nodes.filter((node) => tag(node) === "table:table").length > 100)
    throw new Error("Workbook exceeds 100 sheets.")
  const sheets = nodes
    .filter((node) => tag(node) === "table:table")
    .map((node, index) => ({
      name: attr(node, "table:name") || `Sheet ${index + 1}`,
      ...readTable(node),
    }))
  return { sheets }
}

export async function parseOdp(
  bytes: ArrayBuffer | Uint8Array | JSZip
): Promise<{ slides: OpenDocumentSlide[] }> {
  const { zip, root, nodes } = await open(bytes, "presentation")
  const { blocks, image } = await blockReader(zip, root)
  if (nodes.filter((node) => tag(node) === "draw:page").length > 500)
    throw new Error("Presentation exceeds 500 slides.")
  const slides = await Promise.all(
    nodes
      .filter((node) => tag(node) === "draw:page")
      .map(async (page, index) => {
        const content = children(page).filter((node) => tag(node) !== "presentation:notes")
        const notesNode = children(page).find((node) => tag(node) === "presentation:notes")
        const notes = notesNode && [...descendants(children(notesNode), "text:p")].map(text).join("\n").trim()
        const titleFrame = [...descendants(content, "draw:frame")].find((frame) =>
          ["title", "centered-title"].includes(attr(frame, "presentation:class") ?? "")
        )
        const title =
          titleFrame && [...descendants(children(titleFrame), "text:p")].map(text).join(" ").trim()
        const body = titleFrame ? content.filter((node) => node !== titleFrame) : content
        const images = await Promise.all([...descendants(body, "draw:image")].map(image))
        return {
          index,
          name: attr(page, "draw:name") || `Slide ${index + 1}`,
          title: title || undefined,
          blocks: await blocks(body),
          images: images.filter((src): src is string => !!src),
          notes: notes || undefined,
        }
      })
  )
  return { slides }
}
