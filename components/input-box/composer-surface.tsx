"use client"

import * as React from "react"
import { cn } from "@/lib/utils"

/**
 * T3 Code ComposerSurface & ComposerBanner primitives.
 * Provides the signature glass/raised card, tucked top drawer attachments,
 * and optional lower context strip.
 */

function Shell({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="composer-shell"
      className={cn(
        "relative isolate mx-auto w-full min-w-0 max-w-[var(--chat-content-max-width)]",
        className
      )}
      {...props}
    />
  )
}

function Host({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="composer-host"
      className={cn("relative z-10 w-full rounded-2xl", className)}
      {...props}
    />
  )
}

function ContextStrip({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="composer-context-strip"
      className={cn(
        "relative z-0 flex w-full items-center gap-2 overflow-x-clip px-2 pt-2 text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

export const ComposerSurface = {
  Shell,
  Host,
  ContextStrip,
}

export type ComposerBannerVariant = "default" | "info" | "warning" | "error"

function BannerDock({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="composer-banner-dock"
      className={cn(
        "relative z-0 mx-auto -mb-[calc(1rem+1px)] flex w-[calc(100%-2*var(--chat-composer-drawer-inset))] items-end gap-1.5 empty:hidden",
        className
      )}
      {...props}
    />
  )
}

function BannerColumn({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="composer-banner-column"
      className={cn("flex min-w-0 flex-1 flex-col gap-1 empty:hidden", className)}
      {...props}
    />
  )
}

const BannerSurface = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement> & { variant?: ComposerBannerVariant }
>(function BannerSurface({ variant = "default", className, ...props }, ref) {
  return (
    <div
      ref={ref}
      data-composer-banner-surface="attached"
      data-variant={variant}
      className={cn(
        "composer-banner-surface relative isolate rounded-t-2xl pb-[calc(1rem+1px)] text-xs",
        className
      )}
      {...props}
    />
  )
})

export const ComposerBanner = {
  Dock: BannerDock,
  Column: BannerColumn,
  Surface: BannerSurface,
}
