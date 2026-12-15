"use client"

import { memo, useContext, useMemo, useState } from "react"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { ChevronDown, ExternalLink, FileText, Library } from "lucide-react"
import { cn } from "@/lib/utils"
import { ComposerCitationActions } from "@/features/chat/messages/citations/assistant-quote-navigation"
import type { SourceItem } from "@/shared/contracts/chat/messages"

interface SourcesFooterProps {
  content: string
  sources: Record<string, SourceItem>
}

function parseDocumentSource(url: string) {
  if (/^https?:\/\//i.test(url)) return null
  const page = url.match(/#page=(\d+)$/)
  const path = page ? url.slice(0, page.index) : url
  const bank = path.match(/^bank:\/\/([^/]+)\//)
  return { bankName: bank?.[1], filename: path.slice(bank?.[0].length ?? 0), page: page?.[1] }
}

export function getDomain(urlString: string): string {
  try {
    const hostname = new URL(urlString).hostname.replace("www.", "")
    const parts = hostname.split(".")
    return parts.length >= 2 ? parts[parts.length - 2] : parts[0] || hostname
  } catch {
    return urlString
  }
}

export function getFaviconUrl(url: string): string {
  try {
    return `https://www.google.com/s2/favicons?domain=${new URL(url).hostname}&sz=32`
  } catch {
    return ""
  }
}

export const SourcesFooter = memo(function SourcesFooter({ sources, content }: SourcesFooterProps) {
  const [isOpen, setIsOpen] = useState(false)
  const sourceCount = useMemo(() => Object.keys(sources).length, [sources])

  const expandedData = useMemo(() => {
    if (!isOpen || sourceCount === 0) return null
    const prose = content.replace(/```[\s\S]*?```|`[^`\n]+`/g, "")
    const cited = new Set(Array.from(prose.matchAll(/\[(\d+)\](?!\()/g), (m) => m[1]))
    const missing = [...cited].filter((id) => !sources[id])
    const entries = Object.entries(sources).sort(([a], [b]) => Number(cited.has(b)) - Number(cited.has(a)))
    return { cited, missing, entries }
  }, [isOpen, sourceCount, content, sources])

  if (sourceCount === 0) return null

  return (
    <Collapsible open={isOpen} onOpenChange={setIsOpen} className="mt-4">
      <CollapsibleTrigger className="flex items-center gap-2 text-muted-foreground hover:text-foreground transition-colors group text-[13px]">
        <span className="font-medium">Sources ({sourceCount})</span>
        <ChevronDown className={cn("h-4 w-4 transition-transform duration-200", isOpen && "rotate-180")} />
      </CollapsibleTrigger>

      <CollapsibleContent className="mt-3">
        {expandedData && (
          <>
            {expandedData.missing.length > 0 && (
              <p className="mb-2 text-xs text-muted-foreground">
                No source for {expandedData.missing.map((id) => `[${id}]`).join(", ")}
              </p>
            )}
            <div className="flex gap-3 overflow-x-auto pb-2 scrollbar-thin scrollbar-thumb-muted scrollbar-track-transparent">
              {expandedData.entries.map(([id, source]) => (
                <SourceCard key={id} id={id} source={source} cited={expandedData.cited.has(id)} />
              ))}
            </div>
          </>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
})

interface SourceCardProps {
  id: string
  source: SourceItem
  cited?: boolean
}

export function useOpenSource(source: SourceItem) {
  const actions = useContext(ComposerCitationActions)
  const { pdf, fileId, title } = source
  if (pdf && actions) return () => actions.reveal(pdf)
  if (fileId && title && actions) return () => actions.openDocument(fileId, title)
  if (/^https?:\/\//i.test(source.url)) return () => window.open(source.url, "_blank", "noopener,noreferrer")
}

export const SourceCard = memo(function SourceCard({ id, source, cited = true }: SourceCardProps) {
  const file = parseDocumentSource(source.url)
  const domain = file?.filename ?? getDomain(source.url)
  const handleClick = useOpenSource(source)
  const snippet = source.snippet?.slice(0, 100) || ""

  return (
    <button
      disabled={!handleClick}
      onClick={handleClick}
      className={cn(
        "flex-shrink-0 w-52 py-2 px-3 rounded-xl border border-border/50",
        "hover:border-border rounded-[8px] border-border bg-card hover:bg-accent",
        "transition-colors duration-200 text-left",
        handleClick ? "cursor-pointer" : "cursor-default",
        "group focus:outline-none focus:ring-2 focus:ring-primary/50"
      )}
    >
      <span className="text-[10px] text-muted-foreground">
        {source.selected ? (cited ? "Selected · Cited" : "Selected") : cited ? "Cited" : "Retrieved"}
      </span>
      {file?.bankName && (
        <div className="flex items-center gap-1 mb-1">
          <Library className="h-3 w-3 text-purple-400 flex-shrink-0" />
          <span className="text-[10px] font-medium text-purple-400 truncate">{file.bankName}</span>
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0 overflow-hidden flex-1">
          <span className="text-sm text-muted-foreground font-medium flex-shrink-0">[{id}]</span>
          {file ? (
            <FileText className="h-4 w-4 text-purple-400 flex-shrink-0" />
          ) : (
            <img
              src={getFaviconUrl(source.url)}
              alt=""
              className="h-4 w-4 rounded-sm flex-shrink-0"
              onError={(e) => {
                ;(e.target as HTMLImageElement).style.display = "none"
              }}
            />
          )}
          <span className="text-sm text-muted-foreground font-medium truncate">{domain}</span>
        </div>
        {!file && (
          <ExternalLink className="h-3 w-3 text-muted-foreground/50 group-hover:text-muted-foreground transition-colors flex-shrink-0" />
        )}
      </div>

      {file?.page && (
        <div className="flex items-center gap-1 mt-1 ml-6">
          <span className="text-xs font-medium text-purple-400">Page {file.page}</span>
        </div>
      )}

      {snippet && (
        <p className="text-xs text-muted-foreground/70 line-clamp-2 leading-tight mt-1">{snippet}</p>
      )}
    </button>
  )
})

export const CitationLink = memo(function CitationLink({ id, source }: { id: string; source: SourceItem }) {
  const open = useOpenSource(source)
  return (
    <Tooltip delayDuration={200}>
      <TooltipTrigger asChild>
        <button
          type="button"
          disabled={!open}
          data-citation-link=""
          className="inline-flex items-center rounded px-1 py-0 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-primary cursor-pointer transition-colors"
          onClick={open}
        >
          [{id}]
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="p-0 border border-border/50 rounded-xl">
        <SourceCard id={id} source={source} />
      </TooltipContent>
    </Tooltip>
  )
})
