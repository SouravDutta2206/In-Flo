import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function formatTokens(tokens: number) {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return tokens.toString()
}

const SUPPORTED_DOC_EXTENSIONS = [
  ".pdf",
  ".md",
  ".markdown",
  ".txt",
  ".json",
  ".csv",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".css",
  ".html",
  ".yaml",
  ".yml",
  ".toml",
  ".sql",
]

export function isSupportedDocFile(file: File): boolean {
  const lower = file.name.toLowerCase()
  return SUPPORTED_DOC_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

export function isPdfFile(file: File): boolean {
  return file.name.toLowerCase().endsWith(".pdf")
}
