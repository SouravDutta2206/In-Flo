import { Type } from "typebox"
import { v4 as uuidv4 } from "uuid"
import type { AgentTool } from "@/server/agent/engine"
import { clampInt, defineTool, textResult } from "@/server/tools/shared/helpers"

export function createHtmlRenderTool(opts: {
  onHtmlRender: (payload: { id: string; title: string; html: string; height?: number }) => void
}): AgentTool<any> {
  return defineTool({
    name: "html_render",
    label: "Render HTML Visual",
    description:
      "Show a finished, self-contained HTML visual (chart, SVG diagram, comparison table, or interactive widget) inline in the thread. Do not announce or restate the visual in prose. Frame width matches reply width (~728px desktop) on the thread background and auto-fits content height up to 2000px. Leave html, body, and the outer wrapper with NO background color, NO outer card/border, NO banner title, and NO side padding — In-Flo already adds an 8px gutter and sets the base font and text color. Use fluid widths within it, give charts fixed pixel heights and clean SVG/Canvas styling with crisp labels, legends, and tabular numerals (`font-variant-numeric: tabular-nums`), and never use `vh` units or `height: 100%` on html/body. Always use the injected `:root` theme CSS variables instead of hardcoded light/dark colors: `--background`, `--foreground`, `--muted`, `--muted-foreground`, `--card`, `--card-foreground`, `--secondary`, `--border`, `--ring`, `--primary`, `--accent`, `--accent-surface`, `--destructive`, `--destructive-surface`, `--warning`, `--warning-surface`, `--success`, `--info`, `--code-background`, `--chart-1` to `--chart-6`, `--radius`, `--font-sans`, `--font-mono`. Any inner box/tile that needs its own surface gets `background: var(--card); border: 1px solid var(--border); padding: 16px; border-radius: var(--radius);`. Do not rely on local file paths.",
    parameters: Type.Object({
      title: Type.String({ description: "Short descriptive title for the visual." }),
      html: Type.String({
        description:
          "Complete self-contained HTML document or fragment with inline CSS/JS/SVG using the injected :root theme CSS variables.",
      }),
      height: Type.Optional(
        Type.Number({
          description:
            "Initial frame height in CSS pixels (80 to 2000, default 360). Frame auto-fits content height.",
        })
      ),
    }),
    async execute(_id, params) {
      const html = String(params.html || "")
      if (!html.trim()) return textResult("Cannot render empty HTML.")
      const id = uuidv4(),
        title = String(params.title || "Visual Preview").slice(0, 120),
        height = clampInt(params.height, 360, 80, 2000)
      opts.onHtmlRender({ id, title, html, height })
      return textResult(`Rendered inline HTML visual "${title}" (${height}px).`, { id, title, height })
    },
  })
}
