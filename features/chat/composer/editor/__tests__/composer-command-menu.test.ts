import test from "node:test"
import assert from "node:assert/strict"
import { buildSlashCommandItems } from "@/features/chat/composer/editor/composer-command-menu"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

const codexAgent: ExternalAgentConfig = {
  id: "acp:codex",
  name: "Codex",
  kind: "acp",
  command: "npx",
  args: [],
  env: {},
  secretEnvKeys: [],
  authDriver: "codex_cli",
  enabled: true,
  isPreset: true,
  createdAt: "",
  updatedAt: "",
  advertisedSlashCommands: [
    { name: "compact", description: "Compact conversation" },
    { name: "goal", description: "Run autonomous goal" },
    { name: "review", description: "Review diff" },
    { name: "plan", description: "Turn plan mode on" },
    { name: "rename", description: "Rename session" },
    { name: "vim", description: "Toggle vim" },
    { name: "feedback", description: "Send feedback" },
    { name: "refactor", kind: "skill", description: "Refactor code" },
    { name: "openai-templates:budget", kind: "skill", description: "Plugin skill" },
  ],
}

test("buildSlashCommandItems filters ACP commands, formats Codex skills as /skill:<name>, and ranks name matches first", () => {
  const emptyThreadItems = buildSlashCommandItems({
    space: "code",
    query: "",
    webSearch: false,
    deepResearch: false,
    selectedAgentId: "acp:codex",
    activeExternalAgent: codexAgent,
    hasConversationHistory: false,
    currentThinkingLabel: "High",
  })

  const agentCmdLabels = emptyThreadItems.filter((i) => i.type === "agent-slash-command").map((i) => i.label)
  assert.deepEqual(agentCmdLabels, [
    "/compact",
    "/goal",
    "/review",
    "/plan",
    "/skill:refactor",
    "/skill:openai-templates:budget",
  ])

  const searchSkill = buildSlashCommandItems({
    space: "code",
    query: "skill:ref",
    webSearch: false,
    deepResearch: false,
    selectedAgentId: "acp:codex",
    activeExternalAgent: codexAgent,
    hasConversationHistory: true,
  })
  assert.equal(searchSkill[0]?.label, "/skill:refactor")

  const thinkItem = emptyThreadItems.find((i) => i.type === "slash-command" && i.command === "think")
  assert.match(thinkItem?.description ?? "", /Current: High/)

  const searchG = buildSlashCommandItems({
    space: "code",
    query: "g",
    webSearch: false,
    deepResearch: false,
    selectedAgentId: "acp:codex",
    activeExternalAgent: codexAgent,
    hasConversationHistory: true,
  })
  assert.equal(searchG[0]?.label, "/goal")
})

test("buildSlashCommandItems includes built-in compact in the menu", () => {
  const items = buildSlashCommandItems({
    space: "chat",
    query: "",
    webSearch: false,
    deepResearch: false,
    selectedAgentId: "builtin",
    hasConversationHistory: false,
  })
  assert.equal(
    items.some((i) => i.label === "/compact"),
    true
  )
})
