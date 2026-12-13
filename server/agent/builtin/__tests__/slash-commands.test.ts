import test from "node:test"
import assert from "node:assert/strict"
import { resolveBuiltinSlashCommand } from "@/server/agent/builtin/slash-commands"
import { createBeforeToolCallGate } from "@/server/agent/builtin/tool-assembly"
import { parseSlashCommand } from "@/shared/chat/slash-commands"

test("resolveBuiltinSlashCommand handles /plan, /review, and ephemeral /compact", async () => {
  const plan = await resolveBuiltinSlashCommand({
    parsed: parseSlashCommand("/plan add caching")!,
    threadId: "t1",
    ephemeral: false,
    space: "code",
    provider: "openai",
    modelId: "gpt-4.1",
    attachedFiles: [],
    selectedDocumentBanks: [],
  })
  assert.equal(plan?.kind, "turn_override")
  assert.equal(plan?.planMode, true)
  assert.match(plan?.promptText ?? "", /update_plan/)

  const emptyPlan = await resolveBuiltinSlashCommand({
    parsed: parseSlashCommand("/plan")!,
    threadId: "t1",
    ephemeral: false,
    space: "code",
    provider: "openai",
    modelId: "gpt-4.1",
    attachedFiles: [],
    selectedDocumentBanks: [],
  })
  assert.equal(emptyPlan?.kind, "command_handled")

  const compactEphemeral = await resolveBuiltinSlashCommand({
    parsed: parseSlashCommand("/compact")!,
    threadId: "ephemeral",
    ephemeral: true,
    space: "chat",
    provider: "openai",
    modelId: "gpt-4.1",
    attachedFiles: [],
    selectedDocumentBanks: [],
  })
  assert.equal(compactEphemeral?.kind, "command_handled")
})

test("createBeforeToolCallGate blocks mutating tools and update_plan in planMode", async () => {
  const gate = createBeforeToolCallGate({
    threadId: "t1",
    runId: "r1",
    space: "code",
    planMode: true,
    webSearch: false,
    selectedBankIds: [],
    attachedFiles: [],
    approvalPolicy: "auto-all",
    workspacePath: null,
    isWrapUpRequested: () => false,
    finalizeThinking: () => {},
    upsertToolPart: () => {},
    getToolPart: () => undefined,
    emit: () => {},
  })

  const writeBlocked = await gate({
    toolCall: { type: "toolCall", id: "1", name: "write_file", arguments: {} },
    args: {},
  } as never)
  assert.equal(writeBlocked?.block, true)

  const planBlocked = await gate({
    toolCall: { type: "toolCall", id: "2", name: "update_plan", arguments: {} },
    args: {},
  } as never)
  assert.equal(planBlocked?.block, true)

  const readAllowed = await gate({
    toolCall: { type: "toolCall", id: "3", name: "read_file", arguments: {} },
    args: {},
  } as never)
  assert.equal(readAllowed, undefined)
})
