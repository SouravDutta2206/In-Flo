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

interface FileIconSpec {
  Icon: React.ComponentType<{ className?: string }>
  colorClass: string
}

const C = {
  red: "text-[#d52c36] dark:text-[#ff6762]",
  orange: "text-[#d47628] dark:text-[#ffa359]",
  yellow: "text-[#d5a910] dark:text-[#ffd452]",
  green: "text-[#199f43] dark:text-[#5ecc71]",
  cyan: "text-[#1ca1c7] dark:text-[#68cdf2]",
  teal: "text-[#17a5af] dark:text-[#64d1db]",
  blue: "text-[#1a85d4] dark:text-[#69b1ff]",
  purple: "text-[#693acf] dark:text-[#9d6afb]",
  magenta: "text-[#a631be] dark:text-[#d568ea]",
  pink: "text-[#d32a61] dark:text-[#ff678d]",
  rust: "text-[#d5512f] dark:text-[#ff8c5b]",
  gray: "text-[#84848a] dark:text-[#adadb1]",
  fg: "text-foreground/80",
} as const

function buildSpecMap(
  groups: ReadonlyArray<readonly [keys: readonly string[], spec: FileIconSpec]>
): Record<string, FileIconSpec> {
  const out: Record<string, FileIconSpec> = {}
  for (const [keys, spec] of groups) for (const k of keys) out[k] = spec
  return out
}

const ENV_LOCK: FileIconSpec = { Icon: Lock, colorClass: C.yellow }
const TEST_SPEC: FileIconSpec = { Icon: TestTube2, colorClass: C.red }
const DEFAULT_FILE_SPEC: FileIconSpec = { Icon: File, colorClass: C.gray }

const BY_FILENAME = buildSpecMap([
  [["package.json"], { Icon: Package, colorClass: C.red }],
  [["package-lock.json"], { Icon: Lock, colorClass: C.red }],
  [["pnpm-lock.yaml", "pnpm-lock.yml"], { Icon: Lock, colorClass: C.orange }],
  [["pnpm-workspace.yaml"], { Icon: Settings, colorClass: C.orange }],
  [["yarn.lock"], { Icon: Lock, colorClass: C.blue }],
  [["tsconfig.json"], { Icon: Settings, colorClass: C.blue }],
  [["next.config.ts", "next.config.mjs", "next.config.js"], { Icon: Settings, colorClass: C.fg }],
  [["tailwind.config.js", "tailwind.config.ts"], { Icon: Settings, colorClass: C.cyan }],
  [["postcss.config.mjs", "postcss.config.js"], { Icon: Settings, colorClass: C.red }],
  [["dockerfile"], { Icon: Code2, colorClass: C.blue }],
  [["makefile"], { Icon: FileTerminal, colorClass: C.orange }],
  [[".gitignore", ".gitattributes"], { Icon: GitBranch, colorClass: C.rust }],
  [[".env", ".env.local"], ENV_LOCK],
  [[".env.example"], { Icon: Settings, colorClass: C.yellow }],
  [["license"], { Icon: BookOpen, colorClass: C.gray }],
  [["readme.md"], { Icon: BookOpen, colorClass: C.green }],
])

const BY_EXT = buildSpecMap([
  [["ts", "mts", "cts", "py", "c", "cpp", "lua"], { Icon: FileCode2, colorClass: C.blue }],
  [["tsx", "jsx", "go", "dart"], { Icon: FileCode2, colorClass: C.cyan }],
  [["js", "mjs", "cjs"], { Icon: FileCode2, colorClass: C.yellow }],
  [["rs", "java", "swift", "zig"], { Icon: FileCode2, colorClass: C.orange }],
  [["h", "hpp", "php"], { Icon: FileCode2, colorClass: C.purple }],
  [["astro", "cs", "ex", "exs"], { Icon: FileCode2, colorClass: C.magenta }],
  [["svelte", "rb", "scala"], { Icon: FileCode2, colorClass: C.red }],
  [["kt"], { Icon: FileCode2, colorClass: C.pink }],
  [["vue"], { Icon: FileCode2, colorClass: C.green }],
  [["html", "htm", "xml"], { Icon: Code2, colorClass: C.orange }],
  [["css", "less"], { Icon: Hash, colorClass: C.purple }],
  [["scss", "sass"], { Icon: Hash, colorClass: C.pink }],
  [["json", "jsonc", "jsonl", "ndjson"], { Icon: FileJson, colorClass: C.orange }],
  [["ipynb"], { Icon: BookOpen, colorClass: C.orange }],
  [["mmd", "mermaid", "drawio"], { Icon: Code2, colorClass: C.teal }],
  [["yml", "yaml"], { Icon: Braces, colorClass: C.red }],
  [["graphql", "gql"], { Icon: Braces, colorClass: C.pink }],
  [["toml", "ini", "cfg"], { Icon: Settings, colorClass: C.gray }],
  [["env"], ENV_LOCK],
  [["sql", "db", "sqlite", "sqlite3"], { Icon: Database, colorClass: C.magenta }],
  [["prisma"], { Icon: Database, colorClass: C.cyan }],
  [["sh", "bash", "zsh", "bat", "cmd"], { Icon: FileTerminal, colorClass: C.green }],
  [["ps1"], { Icon: FileTerminal, colorClass: C.blue }],
  [["diff", "patch"], { Icon: FileDiff, colorClass: C.green }],
  [["md", "mdx", "markdown"], { Icon: FileText, colorClass: C.green }],
  [["txt", "log"], { Icon: FileText, colorClass: C.gray }],
  [["doc", "docx", "odt"], { Icon: FileText, colorClass: C.blue }],
  [["ppt", "pptx", "odp"], { Icon: FileType, colorClass: C.orange }],
  [["pdf"], { Icon: FileType, colorClass: C.red }],
  [["csv", "tsv", "xls", "xlsx", "ods"], { Icon: FileSpreadsheet, colorClass: C.green }],
  [["ttf", "otf", "woff", "woff2"], { Icon: FileType, colorClass: C.purple }],
  [["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico"], { Icon: ImageIcon, colorClass: C.pink }],
  [["svg"], { Icon: ImageIcon, colorClass: C.orange }],
  [["mp4", "webm", "mov"], { Icon: Film, colorClass: C.magenta }],
  [["mp3", "wav", "ogg", "m4a", "flac"], { Icon: Music, colorClass: C.teal }],
  [["zip", "tar", "gz", "rar", "7z"], { Icon: FileArchive, colorClass: C.orange }],
])

const TEST_FILE_PATTERN = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/i

function resolveFileIconSpec(pathValue: string): FileIconSpec {
  const slash = Math.max(pathValue.lastIndexOf("/"), pathValue.lastIndexOf("\\"))
  const base = (slash >= 0 ? pathValue.slice(slash + 1) : pathValue).toLowerCase()
  if (BY_FILENAME[base]) return BY_FILENAME[base]
  if (base.startsWith(".env.")) return ENV_LOCK
  if (TEST_FILE_PATTERN.test(base)) return TEST_SPEC
  const dotIdx = base.lastIndexOf(".")
  return dotIdx > 0 ? (BY_EXT[base.slice(dotIdx + 1)] ?? DEFAULT_FILE_SPEC) : DEFAULT_FILE_SPEC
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
      className={cn("h-3.5 w-3.5 shrink-0", ignored ? "text-muted-foreground/50" : colorClass, className)}
    />
  )
})
