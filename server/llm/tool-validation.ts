import type { TSchema } from "typebox"
import { Value } from "typebox/value"
import type { Tool, ToolCall } from "./types"
export function validateToolArguments(tool: Tool, call: ToolCall) {
  if (call.argumentsError) throw new Error(call.argumentsError)
  const schema = tool.parameters as TSchema
  const args = Value.Convert(schema, structuredClone(call.arguments ?? {}))
  if (!Value.Check(schema, args)) {
    const reasons = [...Value.Errors(schema, args)].map((e) => e.instancePath + " " + e.message)
    throw new Error("Invalid arguments for " + tool.name + ": " + reasons.join(", "))
  }
  return args
}
