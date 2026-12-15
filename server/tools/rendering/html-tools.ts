import { Type } from "typebox"
import { v4 as uuidv4 } from "uuid"
import type { AgentTool } from "@/server/agent/engine"
import { clampInt, defineTool, textResult } from "@/server/tools/shared/helpers"

export function createHtmlRenderTool(opts: {
  onHtmlRender: (payload: { id: string; title: string; html: string; height?: number }) => void
}): AgentTool {
  return defineTool({
    name: "html_render",
    label: "Render HTML Visual",
    description: `Show a finished self-contained HTML chart, diagram, table or interactive widget inline. Do not announce or repeat it in prose. No local files. The dark frame provides an 8px gutter, sans font, tabular numbers and auto-height up to 2000px. Keep html/body and outer wrapper transparent, fluid and unboxed with no side padding or banner. Avoid vh and full-height roots. Design for 320–720px, wrap labels and controls, and keep plots legible at narrow widths.

Use injected CSS variables, never hardcoded colors. Text uses --foreground and --muted-foreground. Use --card, --border and --radius sparingly for grouped content. No nested cards, shadows, gradients or decorative outlines. Prefer a single --chart-1 series with --chart-neutral for context. Use --chart-2 through --chart-6 only to distinguish real series, consistently across plots. Reserve --success, --warning and --destructive for meaning. Pair colors with text or distinct marks. Canvas must resolve tokens via getComputedStyle(document.documentElement).

Prefer these built-in classes without restyling them:
- Optional summary strip above the plot: <div class="if-metrics"><div>Label<strong>42 ms</strong>Comparison</div>…</div>. Up to four useful metrics, no individual tiles.
- <figure class="if-chart"><header>Short descriptive heading</header>…<figcaption class="if-note">Units, source or uncertainty if needed</figcaption></figure>. Use .if-legend only for multiple series without direct labels.
- For ranked comparisons repeat <div class="if-bar"><span>Name</span><i aria-hidden="true" style="--value:65%;--series:var(--chart-1)"></i><span>65 ms</span></div>. Scale widths from zero against one shared maximum. Show each value once, outside the bar. Use SVG for signed or non-linear axes.
- For trends use fluid SVG with readable 12px labels, 2px lines, sparse ticks, hairline --chart-grid guides and no enclosing plot border. Include units and an accessible summary. Use .if-controls around real buttons with synchronized aria-pressed states. Keep essential values visible without hover and support keyboard and touch.`,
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
