import Image from "next/image"
import { Bot } from "lucide-react"
import { cn } from "@/lib/utils"
import { resolveProviderLogoPath } from "@/components/branding/model-logos"
import { getProviderDisplayName } from "@/shared/providers/provider-families"
export function ProviderLogo({
  provider,
  size = 16,
  className,
}: {
  provider: string
  size?: number
  className?: string
}) {
  const logoPath = resolveProviderLogoPath(provider)
  if (logoPath) {
    return (
      <Image
        src={logoPath}
        alt=""
        aria-hidden="true"
        width={size}
        height={size}
        className={cn("shrink-0 object-contain", className)}
      />
    )
  }
  if (provider.startsWith("acp:")) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center rounded-sm bg-primary/12 text-primary",
          className
        )}
        style={{ width: size, height: size }}
      >
        <Bot className="h-[72%] w-[72%]" />
      </span>
    )
  }
  const initial = getProviderDisplayName(provider).charAt(0).toUpperCase()
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-sm bg-muted font-mono text-[10px] font-semibold text-foreground/80",
        className
      )}
      style={{ width: size, height: size }}
    >
      {initial}
    </span>
  )
}
