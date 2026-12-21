import type { AttachmentReadMode } from "@/shared/contracts/settings"

export function resolveAttachmentReadMode(
  setting: AttachmentReadMode | undefined,
  provider: string
): "tools" | "direct" {
  if (setting === "tools" || setting === "direct") return setting
  return provider.trim().toLowerCase() === "ollama" ? "direct" : "tools"
}
