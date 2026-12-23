import type { ClientIdentity, SystemMessage, Tool, ToolStateChanges, TranscriptContext } from "./types"
type History = readonly { role: string }[]
export function toToolDeclaration({ name, description, parameters, constrainedSampling }: Tool): Tool {
  return JSON.parse(JSON.stringify({ name, description, parameters, constrainedSampling }))
}
export function declarationsEqual(a: Tool, b: Tool) {
  return JSON.stringify(toToolDeclaration(a)) === JSON.stringify(toToolDeclaration(b))
}
export function createInitialSystemMessage(prompt?: string, tools?: Tool[]): SystemMessage | undefined {
  if (!prompt && !tools?.length) return
  return {
    role: "system",
    content: prompt ?? "",
    timestamp: 0,
    ...(tools?.length ? { toolsAdded: tools.map(toToolDeclaration) } : {}),
  }
}
export function normalizeContext({
  messages,
  systemPrompt,
  tools,
}: TranscriptContext & { systemPrompt?: string; tools?: Tool[] }): TranscriptContext {
  const initial = createInitialSystemMessage(systemPrompt, tools)
  return { messages: initial ? [initial, ...messages] : messages }
}

function systems(history: History) {
  return history.filter((m): m is SystemMessage => m.role === "system")
}
export function getCurrentTools(history: History) {
  const tools = new Map<string, Tool>()
  for (const message of systems(history)) {
    for (const { name } of message.toolsRemoved ?? []) tools.delete(name)
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool)
  }
  return [...tools.values()]
}
export function getToolStateChanges(previous: readonly Tool[], current: readonly Tool[]): ToolStateChanges {
  const changed = (a: readonly Tool[], b: readonly Tool[]) =>
    a.filter((tool) => !b.some((other) => other.name === tool.name && declarationsEqual(tool, other)))
  return {
    toolsAdded: changed(current, previous).map(toToolDeclaration),
    toolsRemoved: changed(previous, current).map(({ name }) => ({ name })),
  }
}

function contentText({ content }: SystemMessage) {
  return typeof content === "string" ? content : content.map((b) => b.text).join("\n")
}
export function getSystemMessageText(message: SystemMessage) {
  return [contentText(message), ...Object.values(message.sections ?? {})].filter(Boolean).join("\n\n")
}
export function getCurrentSystemMessage(history: History): SystemMessage | undefined {
  const updates = systems(history)
  if (!updates.length) return
  const sections = new Map<string, string>()
  for (const update of updates)
    for (const [name, text] of Object.entries(update.sections ?? {})) {
      if (text === null) sections.delete(name)
      else sections.set(name, text)
    }
  const tools = getCurrentTools(updates)
  return {
    role: "system",
    timestamp: updates[0].timestamp,
    content: updates.map(contentText).filter(Boolean).join("\n\n"),
    ...(sections.size ? { sections: Object.fromEntries(sections) } : {}),
    ...(tools.length ? { toolsAdded: tools } : {}),
  }
}
export function getCurrentSystemPrompt(history: History) {
  const message = getCurrentSystemMessage(history)
  return message ? getSystemMessageText(message) : ""
}
export function resolveTranscript(
  context: TranscriptContext,
  supportsMidConversation = false
): TranscriptContext {
  if (supportsMidConversation) return context
  const system = getCurrentSystemMessage(context.messages)
  return system ? { messages: [system, ...context.messages.filter((m) => m.role !== "system")] } : context
}
export function resolveTranscriptTools(history: History, support: "none" | "additions" | "changes") {
  const updates = systems(history)
  let foldedSystemMessages = support === "none" ? updates.length : 0
  if (support === "additions") {
    if (history[0]?.role === "system") foldedSystemMessages = 1
    const names = new Set<string>()
    updates.forEach((message, index) => {
      if (message.toolsRemoved?.length) foldedSystemMessages = index + 1
      for (const { name } of message.toolsAdded ?? []) {
        if (names.has(name)) foldedSystemMessages = index + 1
        names.add(name)
      }
    })
  }
  return { requestTools: getCurrentTools(updates.slice(0, foldedSystemMessages)), foldedSystemMessages }
}
export function mergeClientIdentity(...sources: (ClientIdentity | undefined)[]): ClientIdentity | undefined {
  const fields = sources.flatMap((source) =>
    Object.entries(source ?? {}).filter(([, value]) => value !== undefined)
  )
  return fields.length ? Object.fromEntries(fields) : undefined
}
