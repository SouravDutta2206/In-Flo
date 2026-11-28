"use client"

import { memo } from "react"
import {
  Folder,
  FolderOpen,
  File,
  FileCode2,
  FileJson,
  FileText,
  FileSpreadsheet,
  FileType,
  FileTerminal,
  FileDiff,
  FileArchive,
  Image as ImageIcon,
  Film,
  Music,
  Database,
  Settings,
  Lock,
  GitBranch,
  BookOpen,
  Braces,
  Hash,
  Code2,
  Package,
  TestTube2,
} from "lucide-react"
import { cn } from "@/lib/utils"

/**
 * T3 Code / Pierre-inspired colored file-type icon resolver.
 * Uses crisp, high-contrast light/dark color pairs matching `PierreEntryIcon.tsx`.
 */

interface FileIconSpec {
  Icon: React.ComponentType<{ className?: string }>
  colorClass: string
}

const BY_FILENAME: Record<string, FileIconSpec> = {
  "package.json": { Icon: Package, colorClass: "text-[#d52c36] dark:text-[#ff6762]" },
  "package-lock.json": { Icon: Lock, colorClass: "text-[#d52c36] dark:text-[#ff6762]" },
  "pnpm-lock.yaml": { Icon: Lock, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  "pnpm-lock.yml": { Icon: Lock, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  "pnpm-workspace.yaml": { Icon: Settings, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  "yarn.lock": { Icon: Lock, colorClass: "text-[#1a85d4] dark:text-[#69b1ff]" },
  "tsconfig.json": { Icon: Settings, colorClass: "text-[#1a85d4] dark:text-[#69b1ff]" },
  "next.config.ts": { Icon: Settings, colorClass: "text-foreground/80" },
  "next.config.mjs": { Icon: Settings, colorClass: "text-foreground/80" },
  "next.config.js": { Icon: Settings, colorClass: "text-foreground/80" },
  "tailwind.config.js": { Icon: Settings, colorClass: "text-[#1ca1c7] dark:text-[#68cdf2]" },
  "tailwind.config.ts": { Icon: Settings, colorClass: "text-[#1ca1c7] dark:text-[#68cdf2]" },
  "postcss.config.mjs": { Icon: Settings, colorClass: "text-[#d52c36] dark:text-[#ff6762]" },
  "postcss.config.js": { Icon: Settings, colorClass: "text-[#d52c36] dark:text-[#ff6762]" },
  "dockerfile": { Icon: Code2, colorClass: "text-[#1a85d4] dark:text-[#69b1ff]" },
  "makefile": { Icon: FileTerminal, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  ".gitignore": { Icon: GitBranch, colorClass: "text-[#d5512f] dark:text-[#ff8c5b]" },
  ".gitattributes": { Icon: GitBranch, colorClass: "text-[#d5512f] dark:text-[#ff8c5b]" },
  ".env": { Icon: Lock, colorClass: "text-[#d5a910] dark:text-[#ffd452]" },
  ".env.local": { Icon: Lock, colorClass: "text-[#d5a910] dark:text-[#ffd452]" },
  ".env.example": { Icon: Settings, colorClass: "text-[#d5a910] dark:text-[#ffd452]" },
  "license": { Icon: BookOpen, colorClass: "text-[#84848a] dark:text-[#adadb1]" },
  "readme.md": { Icon: BookOpen, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
}

const BY_EXT: Record<string, FileIconSpec> = {
  // TypeScript / JavaScript / React
  ts: { Icon: FileCode2, colorClass: "text-[#1a85d4] dark:text-[#69b1ff]" },
  mts: { Icon: FileCode2, colorClass: "text-[#1a85d4] dark:text-[#69b1ff]" },
  cts: { Icon: FileCode2, colorClass: "text-[#1a85d4] dark:text-[#69b1ff]" },
  tsx: { Icon: FileCode2, colorClass: "text-[#1ca1c7] dark:text-[#68cdf2]" },
  jsx: { Icon: FileCode2, colorClass: "text-[#1ca1c7] dark:text-[#68cdf2]" },
  js: { Icon: FileCode2, colorClass: "text-[#d5a910] dark:text-[#ffd452]" },
  mjs: { Icon: FileCode2, colorClass: "text-[#d5a910] dark:text-[#ffd452]" },
  cjs: { Icon: FileCode2, colorClass: "text-[#d5a910] dark:text-[#ffd452]" },

  // Web / Styles / Markup
  html: { Icon: Code2, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  htm: { Icon: Code2, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  xml: { Icon: Code2, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  css: { Icon: Hash, colorClass: "text-[#693acf] dark:text-[#9d6afb]" },
  scss: { Icon: Hash, colorClass: "text-[#d32a61] dark:text-[#ff678d]" },
  sass: { Icon: Hash, colorClass: "text-[#d32a61] dark:text-[#ff678d]" },
  less: { Icon: Hash, colorClass: "text-[#693acf] dark:text-[#9d6afb]" },
  vue: { Icon: FileCode2, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
  svelte: { Icon: FileCode2, colorClass: "text-[#d52c36] dark:text-[#ff6762]" },
  astro: { Icon: FileCode2, colorClass: "text-[#a631be] dark:text-[#d568ea]" },

  // Data / Config
  json: { Icon: FileJson, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  jsonc: { Icon: FileJson, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  yml: { Icon: Braces, colorClass: "text-[#d52c36] dark:text-[#ff6762]" },
  yaml: { Icon: Braces, colorClass: "text-[#d52c36] dark:text-[#ff6762]" },
  toml: { Icon: Settings, colorClass: "text-[#84848a] dark:text-[#adadb1]" },
  ini: { Icon: Settings, colorClass: "text-[#84848a] dark:text-[#adadb1]" },
  env: { Icon: Lock, colorClass: "text-[#d5a910] dark:text-[#ffd452]" },
  sql: { Icon: Database, colorClass: "text-[#a631be] dark:text-[#d568ea]" },
  db: { Icon: Database, colorClass: "text-[#a631be] dark:text-[#d568ea]" },
  sqlite: { Icon: Database, colorClass: "text-[#a631be] dark:text-[#d568ea]" },
  graphql: { Icon: Braces, colorClass: "text-[#d32a61] dark:text-[#ff678d]" },
  gql: { Icon: Braces, colorClass: "text-[#d32a61] dark:text-[#ff678d]" },
  prisma: { Icon: Database, colorClass: "text-[#1ca1c7] dark:text-[#68cdf2]" },

  // Systems / Backend Languages
  py: { Icon: FileCode2, colorClass: "text-[#1a85d4] dark:text-[#69b1ff]" },
  rs: { Icon: FileCode2, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  go: { Icon: FileCode2, colorClass: "text-[#1ca1c7] dark:text-[#68cdf2]" },
  java: { Icon: FileCode2, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  kt: { Icon: FileCode2, colorClass: "text-[#d32a61] dark:text-[#ff678d]" },
  c: { Icon: FileCode2, colorClass: "text-[#1a85d4] dark:text-[#69b1ff]" },
  h: { Icon: FileCode2, colorClass: "text-[#693acf] dark:text-[#9d6afb]" },
  cpp: { Icon: FileCode2, colorClass: "text-[#1a85d4] dark:text-[#69b1ff]" },
  hpp: { Icon: FileCode2, colorClass: "text-[#693acf] dark:text-[#9d6afb]" },
  cs: { Icon: FileCode2, colorClass: "text-[#a631be] dark:text-[#d568ea]" },
  rb: { Icon: FileCode2, colorClass: "text-[#d52c36] dark:text-[#ff6762]" },
  php: { Icon: FileCode2, colorClass: "text-[#693acf] dark:text-[#9d6afb]" },
  swift: { Icon: FileCode2, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  dart: { Icon: FileCode2, colorClass: "text-[#1ca1c7] dark:text-[#68cdf2]" },
  lua: { Icon: FileCode2, colorClass: "text-[#1a85d4] dark:text-[#69b1ff]" },
  zig: { Icon: FileCode2, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  scala: { Icon: FileCode2, colorClass: "text-[#d52c36] dark:text-[#ff6762]" },
  ex: { Icon: FileCode2, colorClass: "text-[#a631be] dark:text-[#d568ea]" },
  exs: { Icon: FileCode2, colorClass: "text-[#a631be] dark:text-[#d568ea]" },

  // Shell / Diff
  sh: { Icon: FileTerminal, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
  bash: { Icon: FileTerminal, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
  zsh: { Icon: FileTerminal, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
  ps1: { Icon: FileTerminal, colorClass: "text-[#1a85d4] dark:text-[#69b1ff]" },
  bat: { Icon: FileTerminal, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
  cmd: { Icon: FileTerminal, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
  diff: { Icon: FileDiff, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
  patch: { Icon: FileDiff, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },

  // Docs / Tables
  md: { Icon: FileText, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
  mdx: { Icon: FileText, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
  markdown: { Icon: FileText, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
  txt: { Icon: FileText, colorClass: "text-[#84848a] dark:text-[#adadb1]" },
  pdf: { Icon: FileType, colorClass: "text-[#d52c36] dark:text-[#ff6762]" },
  csv: { Icon: FileSpreadsheet, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
  tsv: { Icon: FileSpreadsheet, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
  xls: { Icon: FileSpreadsheet, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
  xlsx: { Icon: FileSpreadsheet, colorClass: "text-[#199f43] dark:text-[#5ecc71]" },
  doc: { Icon: FileText, colorClass: "text-[#1a85d4] dark:text-[#69b1ff]" },
  docx: { Icon: FileText, colorClass: "text-[#1a85d4] dark:text-[#69b1ff]" },

  // Media
  png: { Icon: ImageIcon, colorClass: "text-[#d32a61] dark:text-[#ff678d]" },
  jpg: { Icon: ImageIcon, colorClass: "text-[#d32a61] dark:text-[#ff678d]" },
  jpeg: { Icon: ImageIcon, colorClass: "text-[#d32a61] dark:text-[#ff678d]" },
  gif: { Icon: ImageIcon, colorClass: "text-[#d32a61] dark:text-[#ff678d]" },
  webp: { Icon: ImageIcon, colorClass: "text-[#d32a61] dark:text-[#ff678d]" },
  avif: { Icon: ImageIcon, colorClass: "text-[#d32a61] dark:text-[#ff678d]" },
  bmp: { Icon: ImageIcon, colorClass: "text-[#d32a61] dark:text-[#ff678d]" },
  ico: { Icon: ImageIcon, colorClass: "text-[#d32a61] dark:text-[#ff678d]" },
  svg: { Icon: ImageIcon, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  mp4: { Icon: Film, colorClass: "text-[#a631be] dark:text-[#d568ea]" },
  webm: { Icon: Film, colorClass: "text-[#a631be] dark:text-[#d568ea]" },
  mov: { Icon: Film, colorClass: "text-[#a631be] dark:text-[#d568ea]" },
  mp3: { Icon: Music, colorClass: "text-[#17a5af] dark:text-[#64d1db]" },
  wav: { Icon: Music, colorClass: "text-[#17a5af] dark:text-[#64d1db]" },
  ogg: { Icon: Music, colorClass: "text-[#17a5af] dark:text-[#64d1db]" },
  m4a: { Icon: Music, colorClass: "text-[#17a5af] dark:text-[#64d1db]" },
  flac: { Icon: Music, colorClass: "text-[#17a5af] dark:text-[#64d1db]" },

  // Archives
  zip: { Icon: FileArchive, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  tar: { Icon: FileArchive, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  gz: { Icon: FileArchive, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  rar: { Icon: FileArchive, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
  "7z": { Icon: FileArchive, colorClass: "text-[#d47628] dark:text-[#ffa359]" },
}

const DEFAULT_FILE_SPEC: FileIconSpec = {
  Icon: File,
  colorClass: "text-[#84848a] dark:text-[#adadb1]",
}

const TEST_FILE_PATTERN = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/i

function resolveFileIconSpec(pathValue: string): FileIconSpec {
  const normalized = pathValue.replace(/\\/g, "/")
  const base = (normalized.split("/").pop() || normalized).toLowerCase()

  if (BY_FILENAME[base]) return BY_FILENAME[base]
  if (base.startsWith(".env.")) return BY_FILENAME[".env"]
  if (TEST_FILE_PATTERN.test(base)) {
    return { Icon: TestTube2, colorClass: "text-[#d52c36] dark:text-[#ff6762]" }
  }

  const dotIdx = base.lastIndexOf(".")
  if (dotIdx > 0) {
    const ext = base.slice(dotIdx + 1)
    if (BY_EXT[ext]) return BY_EXT[ext]
  }
  return DEFAULT_FILE_SPEC
}

export const FileEntryIcon = memo(function FileEntryIcon({
  pathValue,
  kind,
  expanded = false,
  ignored = false,
  className,
}: {
  pathValue: string
  kind: "file" | "dir"
  expanded?: boolean
  ignored?: boolean
  className?: string
}) {
  if (kind === "dir") {
    const FolderIcon = expanded ? FolderOpen : Folder
    return (
      <FolderIcon
        aria-hidden="true"
        className={cn(
          "h-3.5 w-3.5 shrink-0",
          ignored ? "text-muted-foreground/50" : "text-muted-foreground/85",
          className
        )}
      />
    )
  }

  const { Icon, colorClass } = resolveFileIconSpec(pathValue)
  return (
    <Icon
      aria-hidden="true"
      className={cn(
        "h-3.5 w-3.5 shrink-0",
        ignored ? "text-muted-foreground/50" : colorClass,
        className
      )}
    />
  )
})
