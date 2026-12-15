"use client"

import * as React from "react"
import { cn } from "@/lib/utils"

export type ComposerControlSize = "sm" | "xs"

export interface ComposerControlProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  size?: ComposerControlSize
}

/**
 * T3 Code ComposerControl button primitive.
 * Matches T3 Code's compact rounded-lg pill geometry, subtle icon muting, and pressed states.
 */
export const ComposerControl = React.forwardRef<HTMLButtonElement, ComposerControlProps>(
  function ComposerControl({ className, size = "sm", type = "button", ...props }, ref) {
    return (
      <button
        ref={ref}
        type={type}
        className={cn(
          "relative inline-flex shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-[var(--control-radius)] border border-transparent outline-none transition-colors",
          "hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
          "disabled:pointer-events-none disabled:opacity-60 active:scale-[0.98]",
          "[&_svg]:pointer-events-none [&_svg]:shrink-0",
          size === "xs"
            ? "h-6 gap-1 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground [&_svg:not([class*='size-'])]:h-3.5 [&_svg:not([class*='size-'])]:w-3.5"
            : "h-7 gap-1.5 px-2 text-xs sm:text-[13px] font-medium text-foreground/80 hover:text-foreground [&_svg:not([class*='text-'])]:text-muted-foreground [&_svg:not([class*='size-'])]:h-4 [&_svg:not([class*='size-'])]:w-4",
          "aria-pressed:bg-accent aria-pressed:text-accent-foreground aria-pressed:hover:bg-accent/80",
          "h-[29px] rounded-[5px] text-[#aeaeae] hover:text-foreground active:scale-100",
          "aria-pressed:bg-[#303030] aria-pressed:text-[#f4f4f4] aria-pressed:hover:bg-[#383838]",
          className
        )}
        {...props}
      />
    )
  }
)

export function ComposerControlIcon({
  icon: Icon,
  size = "sm",
  className,
}: {
  icon: React.ComponentType<{ className?: string; "aria-hidden"?: boolean }>
  size?: ComposerControlSize
  className?: string
}) {
  return (
    <Icon
      aria-hidden={true}
      className={cn("shrink-0", size === "xs" ? "h-3 w-3" : "h-3.5 w-3.5", className)}
    />
  )
}
