export const EXPLORER_OPEN_KEY = "inflo:file-explorer-open"
export const WORD_WRAP_KEY = "inflo:file-word-wrap"
export const RENDER_MARKDOWN_KEY = "inflo:render-markdown"
export const RENDER_TABLE_KEY = "inflo:render-table"
export const RENDER_HTML_KEY = "inflo:render-html"
export const RENDER_SVG_KEY = "inflo:render-svg"

export function readBoolPref(key: string, fallback: boolean): boolean {
  if (typeof window === "undefined") return fallback
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === "1" || raw === "true") return true
    if (raw === "0" || raw === "false") return false
  } catch {
    // ignore
  }
  return fallback
}

export function writeBoolPref(key: string, value: boolean) {
  try {
    window.localStorage.setItem(key, value ? "1" : "0")
  } catch {
    // ignore
  }
}
