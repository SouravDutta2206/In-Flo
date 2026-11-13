"use client"

import * as React from "react"
import {
  Brain,
  Check,
  Image as ImageIcon,
  Mic,
  Star,
  Type,
  Video,
} from "lucide-react"
import { ProviderLogo, getProviderDisplayName } from "./model-picker-sidebar"
import { cn } from "@/lib/utils"
import type { Model } from "@/types/models"

function formatContextWindow(tokens?: number): string | null {
  if (!tokens || tokens <= 0) return null
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M`
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return String(tokens)
}

function CapabilityIcon({ cap, size = 12 }: { cap: string; size?: number }) {
  switch (cap) {
    case "text":
      return <Type size={size} />
    case "image":
      return <ImageIcon size={size} />
    case "video":
      return <Video size={size} />
    case "audio":
      return <Mic size={size} />
    default:
      return null
  }
}

/**
 * T3 Code ModelListRow visual style adapted to preserve all In-Flo model metadata:
 * provider icon, name, checkmark, Free/Think/context badges, model_id, modality icons, and Star favorite button.
 */
export const ModelListRow = React.memo(function ModelListRow({
  itemKey,
  model,
  providerLabel,
  isSelected,
  isHighlighted,
  isFavorite,
  favoriteStarOnHover = false,
  showProviderName = false,
  onHighlight,
  onSelect,
  onToggleFavorite,
}: {
  itemKey: string
  model: Model
  providerLabel?: string
  isSelected: boolean
  isHighlighted: boolean
  isFavorite: boolean
  favoriteStarOnHover?: boolean
  showProviderName?: boolean
  onHighlight: (itemKey: string) => void
  onSelect: (model: Model) => void
  onToggleFavorite: (provider: string, modelId: string, e?: React.MouseEvent) => void
}) {
  const ctxLabel = formatContextWindow(model.contextWindow)
  const isAcpAgent = model.provider.startsWith("acp:")
  const hasReasoning = Boolean(
    model.reasoning && model.thinkingLevels?.some((l) => l !== "off")
  )
  const hasInputs = Boolean(model.capabilities?.input?.length)
  const hasOutputs = Boolean(model.capabilities?.output?.length)

  return (
    <div
      role="option"
      aria-selected={isSelected}
      data-model-row-key={itemKey}
      data-highlighted={isHighlighted || undefined}
      onMouseMove={() => {
        if (!isHighlighted) onHighlight(itemKey)
      }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onSelect(model)}
      className={cn(
        "group relative flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-none transition-colors",
        isHighlighted ? "bg-foreground/[0.09] text-foreground" : "hover:bg-foreground/[0.06]"
      )}
    >
      {/* Provider logo (consistent across Favorites, Search, and Provider tabs) */}
      <ProviderLogo provider={model.provider} size={16} className="h-4 w-4 shrink-0" />

      {/* Center metadata (preserves all In-Flo model details) */}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className="min-w-0 truncate text-[13px] font-normal leading-snug text-foreground"
            title={model.name}
          >
            {model.name}
          </span>

          {isSelected && (
            <Check className="h-3.5 w-3.5 shrink-0 text-foreground" aria-hidden="true" />
          )}

          {isAcpAgent && (
            <span className="inline-flex shrink-0 items-center rounded border border-primary/25 bg-primary/10 px-1 py-px text-3xs font-medium leading-tight text-primary">
              ACP
            </span>
          )}

          {model.isFree && (
            <span className="inline-flex shrink-0 items-center rounded border border-emerald-500/30 bg-emerald-500/10 px-1 py-px text-3xs font-medium leading-tight text-emerald-600 dark:text-emerald-400">
              Free
            </span>
          )}

          {hasReasoning && (
            <span
              title={`Thinking levels: ${model.thinkingLevels?.join(", ")}`}
              className="inline-flex shrink-0 items-center gap-0.5 rounded border border-primary/25 bg-primary/10 px-1 py-px text-3xs font-medium leading-tight text-primary"
            >
              <Brain className="h-2.5 w-2.5" aria-hidden="true" />
              <span>Think</span>
            </span>
          )}

          {ctxLabel && (
            <span className="shrink-0 font-mono text-3xs tabular-nums text-muted-foreground/80">
              {ctxLabel}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 text-2xs leading-tight text-muted-foreground/75">
          {showProviderName && (
            <>
              <span className="shrink-0 font-medium text-muted-foreground">
                {providerLabel || getProviderDisplayName(model.provider)}
              </span>
              <span aria-hidden="true" className="text-muted-foreground/40">
                ·
              </span>
            </>
          )}
          <span className="min-w-0 truncate font-mono">{model.model_id}</span>
        </div>
      </div>

      {/* Right: Input/Output Modality Icons + T3 Code Star Favorite Button */}
      <div className="flex shrink-0 items-center gap-2">
        {(hasInputs || hasOutputs) && (
          <div className="flex flex-col items-end gap-0.5">
            {hasInputs && (
              <div
                className="flex items-center gap-1 text-info-foreground/85"
                title={`Inputs: ${model.capabilities.input.join(", ")}`}
              >
                {model.capabilities.input.map((cap) => (
                  <CapabilityIcon key={`in-${cap}`} cap={cap} size={11} />
                ))}
              </div>
            )}
            {hasOutputs && (
              <div
                className="flex items-center gap-1 text-success-foreground/85"
                title={`Outputs: ${model.capabilities.output.join(", ")}`}
              >
                {model.capabilities.output.map((cap) => (
                  <CapabilityIcon key={`out-${cap}`} cap={cap} size={11} />
                ))}
              </div>
            )}
          </div>
        )}

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onToggleFavorite(model.provider, model.model_id, e)
          }}
          onMouseDown={(e) => e.stopPropagation()}
          title={isFavorite ? "Remove from favorites" : "Add to favorites"}
          aria-label={isFavorite ? "Remove from favorites" : "Add to favorites"}
          className={cn(
            "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground",
            isFavorite && "text-warning hover:text-warning",
            (!isFavorite || favoriteStarOnHover) &&
              "opacity-0 group-hover:opacity-100 group-data-[highlighted]:opacity-100 focus-visible:opacity-100"
          )}
        >
          <Star
            aria-hidden="true"
            className={cn("h-3.5 w-3.5", isFavorite && "fill-current")}
          />
        </button>
      </div>
    </div>
  )
})
