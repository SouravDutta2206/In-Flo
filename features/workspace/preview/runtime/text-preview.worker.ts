import { parseDelimited, parseLogLines, parseNotebookJson } from "./text-parsers"

export type TextResults = {
  ipynb: ReturnType<typeof parseNotebookJson>
  csv: string[][]
  tsv: string[][]
  log: ReturnType<typeof parseLogLines>
}

self.onmessage = ({ data }: { data: { kind: keyof TextResults; content: string } }) => {
  const { kind, content } = data
  try {
    const value =
      kind === "ipynb"
        ? parseNotebookJson(content)
        : kind === "csv" || kind === "tsv"
          ? parseDelimited(content, kind === "csv" ? "," : "\t")
          : parseLogLines(content)
    self.postMessage({ value })
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "Cannot parse file." })
  }
}
