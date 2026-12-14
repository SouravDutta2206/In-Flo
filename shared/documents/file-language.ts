const EXTENSION_GROUPS: ReadonlyArray<readonly [string, string]> = [
  ["typescript", "ts mts cts"],
  ["tsx", "tsx"],
  ["javascript", "js mjs cjs"],
  ["jsx", "jsx"],
  ["json", "json jsonc jsonl ndjson ipynb"],
  ["markdown", "md mdx markdown mdown mkd"],
  ["css", "css"],
  ["scss", "scss sass"],
  ["less", "less"],
  ["markup", "html htm xml svg vue svelte astro drawio"],
  ["python", "py"],
  ["rust", "rs"],
  ["go", "go"],
  ["java", "java"],
  ["kotlin", "kt kts"],
  ["c", "c h"],
  ["cpp", "cpp cc cxx hpp"],
  ["csharp", "cs"],
  ["bash", "sh bash zsh env"],
  ["powershell", "ps1 psm1"],
  ["yaml", "yml yaml"],
  ["toml", "toml"],
  ["sql", "sql"],
  ["csv", "csv"],
  ["tsv", "tsv"],
  ["text", "txt log mmd mermaid"],
  ["graphql", "graphql gql prisma"],
  ["ruby", "rb"],
  ["php", "php"],
  ["swift", "swift"],
  ["dart", "dart"],
  ["lua", "lua"],
  ["r", "r"],
  ["scala", "scala"],
  ["diff", "diff patch"],
  ["ini", "ini cfg conf"],
  ["docker", "dockerfile"],
  ["makefile", "makefile"],
]

export const EXTENSION_TO_LANGUAGE: Readonly<Record<string, string>> = Object.fromEntries(
  EXTENSION_GROUPS.flatMap(([lang, exts]) => exts.split(" ").map((ext) => [ext, lang] as const))
)

export const FILENAME_TO_LANGUAGE: Readonly<Record<string, string>> = {
  dockerfile: "docker",
  makefile: "makefile",
  ".gitignore": "bash",
  ".dockerignore": "bash",
  ".env": "bash",
  ".env.local": "bash",
  ".env.example": "bash",
  ".npmrc": "ini",
  ".editorconfig": "ini",
}

export const LANGUAGE_ALIASES: Readonly<Record<string, string>> = { ...EXTENSION_TO_LANGUAGE, shell: "bash" }

export function detectFileLanguage(name: string, ext?: string): string {
  const lower = name.toLowerCase()
  if (FILENAME_TO_LANGUAGE[lower]) return FILENAME_TO_LANGUAGE[lower]
  if (lower.startsWith("dockerfile.")) return "docker"
  if (lower.startsWith(".env.")) return "bash"
  const normExt =
    ext !== undefined
      ? ext.toLowerCase().replace(/^\./, "")
      : lower.includes(".")
        ? lower.slice(lower.lastIndexOf(".") + 1)
        : ""
  return EXTENSION_TO_LANGUAGE[normExt] || "text"
}

export function normalizePrismLanguage(language?: string | null): string | null {
  if (!language) return null
  const lower = language.trim().toLowerCase()
  if (!lower || lower === "text" || lower === "plaintext") return null
  return LANGUAGE_ALIASES[lower] || lower
}
