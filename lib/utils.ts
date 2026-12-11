import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function formatCompactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return value.toString()
}

export const formatTokens = (tokens: number): string => formatCompactCount(tokens)

export const SUPPORTED_DOC_EXTENSIONS: readonly string[] = [
  ".pdf", ".md", ".markdown", ".txt", ".json", ".csv", ".ts", ".tsx", ".js", ".jsx",
  ".py", ".go", ".rs", ".java", ".c", ".cpp", ".h", ".css", ".html", ".yaml", ".yml", ".toml", ".sql",
]

export function isSupportedDocFile(file: File): boolean {
  const lower = file.name.toLowerCase()
  return SUPPORTED_DOC_EXTENSIONS.some((ext) => lower.endsWith(ext))
}
