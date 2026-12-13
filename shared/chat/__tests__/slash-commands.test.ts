import test from "node:test"
import assert from "node:assert/strict"
import {
  advertisesGoal,
  filterAcpSlashCommands,
  formatAgentCommandLabel,
  isAcpMaintenanceCommand,
  isSkillReloadSlashCommand,
  parseGoalSlashCommand,
  parseSlashCommand,
  resolveAcpWirePrompt,
  scoreSlashCommandMatch,
} from "@/shared/chat/slash-commands"

test("parseSlashCommand parses commands and rejects path-like tokens", () => {
  assert.deepEqual(parseSlashCommand("/goal ship v1"), { name: "goal", rawName: "goal", args: "ship v1" })
  assert.deepEqual(parseSlashCommand("/mcp:list"), { name: "mcp:list", rawName: "mcp:list", args: "" })
  assert.equal(parseSlashCommand("/src/app.ts"), null)
  assert.equal(parseSlashCommand("/foo\\bar"), null)
  assert.equal(parseSlashCommand("hello /goal"), null)
})

test("filterAcpSlashCommands keeps Codex allowlist + all advertised skills and drops Claude TUI commands", () => {
  const codexFiltered = filterAcpSlashCommands(
    [
      { name: "compact" },
      { name: "goal" },
      { name: "review" },
      { name: "plan" },
      { name: "review-branch" },
      { name: "rename" },
      { name: "skills" },
      { name: "feedback" },
      { name: "status" },
      { name: "vim" },
      { name: "review-agent", kind: "skill", wireName: "$review-agent" },
      { name: "openai-templates:artifact-template-business-review", kind: "skill" },
      { name: "pages:write-page", kind: "skill" },
    ],
    { agentId: "acp:codex", hasConversationHistory: false }
  )
  assert.deepEqual(
    codexFiltered.map((c) => formatAgentCommandLabel(c, { agentId: "acp:codex" })),
    [
      "/compact",
      "/goal",
      "/review",
      "/plan",
      "/skill:review-agent",
      "/skill:openai-templates:artifact-template-business-review",
      "/skill:pages:write-page",
    ]
  )

  assert.equal(
    resolveAcpWirePrompt("/skill:review-agent check auth.ts", codexFiltered),
    "/$review-agent check auth.ts"
  )

  const claudeFiltered = filterAcpSlashCommands(
    [
      { name: "compact" },
      { name: "review" },
      { name: "plan" },
      { name: "cost" },
      { name: "memory" },
      { name: "usage" },
      { name: "context" },
      { name: "todos" },
      { name: "hooks" },
    ],
    { agentId: "acp:claude", hasConversationHistory: true }
  )
  assert.deepEqual(
    claudeFiltered.map((c) => c.name),
    ["compact", "review", "plan"]
  )
})

test("filterAcpSlashCommands lets native commands shadow duplicate skills", () => {
  const deduped = filterAcpSlashCommands(
    [
      { name: "compact" },
      { name: "learn", kind: "skill", description: "Skill version" },
      { name: "learn", description: "Native version" },
    ],
    { agentId: "acp:antigravity", hasConversationHistory: false }
  )
  assert.deepEqual(deduped, [{ name: "compact" }, { name: "learn", description: "Native version" }])
})

test("parseGoalSlashCommand, reload, maintenance, and search ranking helpers", () => {
  assert.deepEqual(parseGoalSlashCommand("/goal"), { action: "show" })
  assert.deepEqual(parseGoalSlashCommand("/goal pause"), { action: "pause" })
  assert.deepEqual(parseGoalSlashCommand("/goal resume"), { action: "resume" })
  assert.deepEqual(parseGoalSlashCommand("/goal clear"), { action: "clear" })
  assert.deepEqual(parseGoalSlashCommand("/goal fix tests"), { action: "set", objective: "fix tests" })
  assert.equal(advertisesGoal([{ name: "goal" }]), true)
  assert.equal(advertisesGoal([{ name: "goal", kind: "skill" }]), false)

  assert.equal(isSkillReloadSlashCommand("/reload-skills", 0), true)
  assert.equal(isSkillReloadSlashCommand("/reload-plugins", 0), true)
  assert.equal(isSkillReloadSlashCommand("/reload-skills", 1), false)

  assert.equal(isAcpMaintenanceCommand("/compact", 0), true)
  assert.equal(isAcpMaintenanceCommand("/logout", 0), true)
  assert.equal(isAcpMaintenanceCommand("/compact", 1), false)

  const goalScore = scoreSlashCommandMatch("goal", "Run autonomous goal", undefined, "g")!
  const exportScore = scoreSlashCommandMatch("export", "Generate transcript", undefined, "g")!
  assert.ok(goalScore < exportScore)
})
