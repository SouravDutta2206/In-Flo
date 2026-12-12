import type { TSchema } from "typebox"
import type { AgentTool, AgentToolResult } from "@/server/agent/engine"

export function defineTool<T extends TSchema, TDetails = Record<string, unknown>>(
  tool: AgentTool<T, TDetails>
): AgentTool<any> {
  return tool as AgentTool<any>
}

export function textResult<T extends Record<string, unknown> = Record<string, unknown>>(
  text: string,
  details: T = {} as T,
  isError?: boolean
): AgentToolResult<T> {
  return isError !== undefined
    ? { content: [{ type: "text", text }], details, isError }
    : { content: [{ type: "text", text }], details }
}

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num =
    typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN
  return Number.isFinite(num) ? Math.min(Math.max(Math.round(num), min), max) : fallback
}

export function truncateOutput(text: string, maxChars: number, suffix?: string): string {
  return text.length <= maxChars
    ? text
    : text.slice(0, maxChars) + (suffix ?? `\n\n...[truncated ${text.length - maxChars} chars]`)
}
