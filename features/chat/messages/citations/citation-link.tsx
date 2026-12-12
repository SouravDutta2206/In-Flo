"use client"

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { SourceItem } from "@/shared/contracts/chat/messages"
import { SourceCard, useOpenSource } from "@/features/chat/messages/citations/sources-footer"

interface CitationLinkProps {
  id: string
  source: SourceItem
}

export function CitationLink({ id, source }: CitationLinkProps) {
  const open = useOpenSource(source)
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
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
    </TooltipProvider>
  )
}
