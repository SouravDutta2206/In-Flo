"use client"

import { useMemo, useRef, useState } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { ViewerEmpty, ViewerNotice, ViewerSearchInput, ViewerSubheader } from "../../viewer-chrome"
import {
  OfficeFile,
  OfficeFileLabel,
  OfficeSheetTabs,
  OfficeSlides,
  OfficeZoom,
  useOfficeViewport,
  type OfficeViewerProps,
} from "./office-viewer-chrome"
import {
  parseOdp,
  parseOds,
  parseOdt,
  type OpenDocumentBlock,
  type OpenDocumentRun,
  type OpenDocumentSlide,
} from "./opendocument-parser"

type OpenDocumentProps = OfficeViewerProps & { kind: "odt" | "ods" | "odp" }

function InlineRuns({ runs }: { runs: OpenDocumentRun[] }) {
  return runs.map((run, index) => (
    <span
      key={index}
      style={{
        fontWeight: run.bold ? "bold" : undefined,
        fontStyle: run.italic ? "italic" : undefined,
        textDecoration: run.underline ? "underline" : undefined,
      }}
    >
      {run.text}
    </span>
  ))
}

function EmbeddedPicture({ src, alt, className }: { src: string; alt: string; className?: string }) {
  // The parser only supplies embedded data URLs, which do not need image optimization.
  return <img src={src} alt={alt} loading="lazy" className={className} />
}

function DocumentBlocks({ blocks }: { blocks: OpenDocumentBlock[] }) {
  return blocks.map((block, index) => {
    switch (block.type) {
      case "heading": {
        const Heading = (["h1", "h2", "h3", "h4", "h5", "h6"] as const)[block.level - 1] ?? "h6"
        return (
          <Heading
            key={index}
            className="mb-[0.4em] mt-[0.8em] whitespace-pre-wrap font-semibold leading-tight"
            style={{ fontSize: `${Math.max(1, 1.85 - block.level * 0.15)}em` }}
          >
            <InlineRuns runs={block.runs} />
          </Heading>
        )
      }
      case "paragraph":
        return (
          <p key={index} className="mb-[0.55em] min-h-[1em] whitespace-pre-wrap">
            <InlineRuns runs={block.runs} />
          </p>
        )
      case "list": {
        const List = block.ordered ? "ol" : "ul"
        return (
          <List
            start={block.start}
            style={{
              listStyleType: block.marker
                ? { a: "lower-alpha", A: "upper-alpha", i: "lower-roman", I: "upper-roman" }[block.marker]
                : undefined,
            }}
            key={index}
            className={`mb-[0.6em] space-y-[0.15em] pl-[1.5em] ${block.ordered ? "list-decimal" : "list-disc"}`}
          >
            {block.items.map((item, itemIndex) => (
              <li key={itemIndex}>
                <DocumentBlocks blocks={item} />
              </li>
            ))}
          </List>
        )
      }
      case "table":
        return (
          <div key={index} className="my-[0.75em] overflow-x-auto">
            {block.truncated && (
              <ViewerNotice>Table preview limited to 1,000 rows and 100 columns.</ViewerNotice>
            )}
            <table className="w-full border-collapse text-[0.9em]">
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.map((cell, colIndex) => {
                      const span = block.spans?.[rowIndex + ":" + colIndex]
                      if (span?.[0] === 0) return null
                      return (
                        <td
                          key={colIndex}
                          colSpan={span?.[0]}
                          rowSpan={span?.[1]}
                          className="whitespace-pre-wrap border border-neutral-300 px-[0.6em] py-[0.3em] align-top"
                        >
                          {cell}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      case "image":
        return (
          <EmbeddedPicture
            key={index}
            src={block.src}
            alt={block.alt}
            className="my-[0.65em] h-auto max-w-full"
          />
        )
    }
  })
}

function TextDocument({ blocks, name, size }: { blocks: OpenDocumentBlock[] } & OfficeViewerProps) {
  const [zoom, setZoom] = useState(1)
  const viewport = useOfficeViewport<HTMLDivElement>()
  if (!blocks.length) return <ViewerEmpty title="This document has no content" />
  const width = Math.max(1, Math.min(760, viewport.width - 32))
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ViewerSubheader
        left={<OfficeFileLabel name={name} size={size} />}
        right={<OfficeZoom zoom={zoom} setZoom={setZoom} />}
      />
      <div ref={viewport.ref} className="min-h-0 flex-1 overflow-auto bg-muted/40 p-4">
        {viewport.width > 0 && (
          <article
            className="mx-auto min-h-64 break-words bg-white font-serif text-base leading-relaxed text-neutral-900 shadow"
            style={{ width, zoom, padding: Math.min(48, width / 12) }}
          >
            <DocumentBlocks blocks={blocks} />
          </article>
        )}
      </div>
    </div>
  )
}

type OpenSheet = Awaited<ReturnType<typeof parseOds>>["sheets"][number]

function columnName(index: number) {
  let name = ""
  for (let number = index + 1; number > 0; number = Math.floor((number - 1) / 26)) {
    name = String.fromCharCode(65 + ((number - 1) % 26)) + name
  }
  return name
}

function OpenSheetGrid({ sheet, query }: { sheet: OpenSheet; query: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const rows = useMemo(() => {
    const term = query.trim().toLowerCase()
    return sheet.rows
      .map((cells, index) => ({ cells, index }))
      .filter(({ cells }) => !term || cells.some((cell) => cell.toLowerCase().includes(term)))
  }, [query, sheet])
  const rowHeight = 28
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => ref.current,
    estimateSize: () => rowHeight,
    overscan: 8,
  })
  const visible = virtual.getVirtualItems()

  if (!rows.length || !sheet.colCount) {
    return <ViewerEmpty title={query.trim() ? "No matching rows" : "This sheet is empty"} />
  }
  const columns = Array.from({ length: sheet.colCount }, (_, index) => index)
  const last = visible.at(-1)
  return (
    <div ref={ref} tabIndex={0} aria-label={sheet.name} className="min-h-0 flex-1 overflow-auto">
      <table
        className="table-fixed border-separate border-spacing-0 text-xs"
        style={{ width: 44 + columns.length * 120 }}
      >
        <colgroup>
          <col className="w-11" />
          {columns.map((index) => (
            <col key={index} className="w-[120px]" />
          ))}
        </colgroup>
        <thead className="sticky top-0 z-20 bg-muted">
          <tr>
            <th aria-label="Row number" className="sticky left-0 border-b border-r bg-muted" />
            {columns.map((index) => (
              <th key={index} scope="col" className="h-7 border-b border-r font-medium">
                {columnName(sheet.columns?.[index] ?? index)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr aria-hidden="true">
            <td colSpan={columns.length + 1} style={{ height: visible[0]?.start ?? 0 }} />
          </tr>
          {visible.map((item) => {
            const row = rows[item.index]
            return (
              <tr key={row.index} style={{ height: rowHeight }}>
                <th
                  scope="row"
                  className="sticky left-0 border-b border-r bg-muted font-mono font-normal text-muted-foreground"
                >
                  {sheet.rowNumbers?.[row.index] ?? row.index + 1}
                </th>
                {columns.map((index) => {
                  const span = sheet.spans?.[row.index + ":" + index]
                  // Keep vertical merges in separate rows so virtualization and filtering preserve coordinates.
                  if (span?.[0] === 0 && index > 0) {
                    for (let x = index - 1; x >= 0; x--) {
                      const prior = sheet.spans?.[row.index + ":" + x]
                      if (!prior) break
                      if (prior[0] > index - x) return null
                    }
                  }
                  return (
                    <td
                      colSpan={span?.[0] || 1}
                      key={index}
                      title={row.cells[index]}
                      className="truncate border-b border-r bg-background px-2"
                    >
                      {row.cells[index]}
                    </td>
                  )
                })}
              </tr>
            )
          })}
          <tr aria-hidden="true">
            <td colSpan={columns.length + 1} style={{ height: virtual.getTotalSize() - (last?.end ?? 0) }} />
          </tr>
        </tbody>
      </table>
    </div>
  )
}

function OpenWorkbook({ sheets, name, size }: { sheets: OpenSheet[] } & OfficeViewerProps) {
  const [selected, setSelected] = useState(0)
  const [query, setQuery] = useState("")
  const sheet = sheets[selected]
  if (!sheet) return <ViewerEmpty title="This spreadsheet has no sheets" />
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ViewerSubheader
        left={<OfficeFileLabel name={name} size={size} />}
        right={<ViewerSearchInput value={query} onChange={setQuery} placeholder="Filter rows…" />}
      />
      {sheet.truncated && (
        <ViewerNotice>Preview limited to the first 1,000 rows and 100 columns.</ViewerNotice>
      )}
      <OpenSheetGrid key={selected} sheet={sheet} query={query} />
      <OfficeSheetTabs names={sheets.map((sheet) => sheet.name)} selected={selected} onSelect={setSelected} />
    </div>
  )
}

function OpenSlide({ slide, thumbnail }: { slide: OpenDocumentSlide; thumbnail: boolean }) {
  return (
    <div className="h-full [container-type:inline-size]">
      <div
        className={`h-full break-words p-[5cqw] text-[2.7cqw] leading-snug ${thumbnail ? "overflow-hidden" : "overflow-auto"}`}
      >
        {slide.title && <h2 className="mb-[0.45em] text-[1.55em] font-semibold">{slide.title}</h2>}
        <DocumentBlocks blocks={slide.blocks} />
      </div>
    </div>
  )
}

export function OpenDocumentFileViewer({ kind, ...props }: OpenDocumentProps) {
  if (kind === "odt") {
    return (
      <OfficeFile<Awaited<ReturnType<typeof parseOdt>>> key={kind} {...props} kind={kind}>
        {({ blocks }) => <TextDocument {...props} blocks={blocks} />}
      </OfficeFile>
    )
  }
  if (kind === "ods") {
    return (
      <OfficeFile<Awaited<ReturnType<typeof parseOds>>> key={kind} {...props} kind={kind}>
        {({ sheets }) => <OpenWorkbook {...props} sheets={sheets} />}
      </OfficeFile>
    )
  }
  return (
    <OfficeFile<Awaited<ReturnType<typeof parseOdp>>> key={kind} {...props} kind={kind}>
      {({ slides }) => (
        <OfficeSlides
          {...props}
          slides={slides.map((slide) => ({ name: slide.title || slide.name, notes: slide.notes }))}
          aspect={16 / 9}
          renderSlide={(index, thumbnail) => <OpenSlide slide={slides[index]} thumbnail={thumbnail} />}
        />
      )}
    </OfficeFile>
  )
}

export default OpenDocumentFileViewer
