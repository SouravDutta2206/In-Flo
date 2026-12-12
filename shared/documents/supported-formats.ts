export const CODE_EXTENSIONS = new Set([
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
  ".xml",
  ".sql",
  ".sh",
  ".ps1",
])
export const TEXT_EXTENSIONS = new Set([
  ...CODE_EXTENSIONS,
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".csv",
  ".yaml",
  ".yml",
  ".toml",
])
export const SUPPORTED_DOC_EXTENSIONS = [".pdf", ...TEXT_EXTENSIONS] as const
export const ACCEPTED_ATTACHMENT_TYPES = SUPPORTED_DOC_EXTENSIONS.join(",")

export function isSupportedDocumentFilename(filename: string): boolean {
  const name = filename.split(/[\\/]/).pop() ?? ""
  const dot = name.lastIndexOf(".")
  if (dot <= 0) return false
  const ext = name.slice(dot).toLowerCase()
  return ext === ".pdf" || TEXT_EXTENSIONS.has(ext)
}

export function isSupportedDocFile(file: Pick<File, "name">): boolean {
  return isSupportedDocumentFilename(file.name)
}
