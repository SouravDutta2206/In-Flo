import assert from "node:assert/strict"
import test from "node:test"
import {
  buildAcpAgentInstructions,
  buildAcpSessionNewInstructionFields,
  buildBuiltinSystemPrompt,
  buildCodexDeveloperInstructionArgs,
  INFLO_ACP_INSTRUCTIONS_MAX_BYTES,
  INFLO_BUILTIN_PROMPT_MAX_BYTES,
  INFLO_CODEX_INSTRUCTIONS_MAX_BYTES,
  utf8ByteLength,
  wrapAcpPromptWithInstructions,
} from "@/server/agent/instructions"

const T3_ONLY_TERMS = [
  "delegate_task",
  "orchestrator_capabilities",
  "link_pull_request",
  "preview_open",
  "device_open",
  "t3_feedback",
  "t3_environment_link",
  "t3_code_instructions",
]

test("buildBuiltinSystemPrompt exposes all Code space capabilities and stays within budget", () => {
  const prompt = buildBuiltinSystemPrompt({
    space: "code",
    workspacePath: "D:/Projects/In-Flo",
    systemDate: "2026-12-08",
    enabledToolGroups: ["coding", "documents", "web"],
    model: "claude-sonnet-4-5",
    reasoningEffort: "medium",
  })

  assert.match(prompt, /Session date: 2026-12-08/)
  assert.match(prompt, /Prefer dedicated tools over shell commands/)
  assert.match(prompt, /Read before editing/)
  assert.match(prompt, /Verify honestly/)
  assert.match(prompt, /read_file/)
  assert.match(prompt, /edit_file/)
  assert.match(prompt, /git_status/)
  assert.match(prompt, /update_plan/)
  assert.match(prompt, /ask_user/)
  assert.match(prompt, /html_render/)
  assert.match(prompt, /thread_search/)
  assert.match(prompt, /thread_organize/)
  assert.match(prompt, /search_documents/)
  assert.match(prompt, /save_to_document_bank/)
  assert.match(prompt, /web_search/)
  assert.match(prompt, /web_fetch/)
  assert.match(prompt, /<runtime_info>/)
  assert.match(prompt, /In-Flo Built-in/)
  assert.match(prompt, /claude-sonnet-4-5/)
  assert.match(prompt, /medium reasoning effort/)
  assert.match(prompt, /D:\/Projects\/In-Flo/)

  for (const forbidden of T3_ONLY_TERMS) {
    assert.equal(prompt.includes(forbidden), false, `Must not include T3-only term: ${forbidden}`)
  }

  assert.ok(
    utf8ByteLength(prompt) <= INFLO_BUILTIN_PROMPT_MAX_BYTES,
    `Built-in code prompt exceeded budget: ${utf8ByteLength(prompt)} > ${INFLO_BUILTIN_PROMPT_MAX_BYTES}`
  )
})

test("buildBuiltinSystemPrompt in Chat space omits coding/git tools and workspace file-link hint", () => {
  const prompt = buildBuiltinSystemPrompt({
    space: "chat",
    workspacePath: null,
    systemDate: "2026-12-08",
    enabledToolGroups: ["documents", "web"],
    model: "gpt-5",
    reasoningEffort: "off",
  })

  assert.match(prompt, /Chat space/)
  assert.match(prompt, /ask_user/)
  assert.match(prompt, /html_render/)
  assert.match(prompt, /thread_search/)
  assert.equal(prompt.includes("git_status"), false)
  assert.equal(prompt.includes("update_plan"), false)
  assert.equal(prompt.includes("off reasoning effort"), false)
})

test("buildAcpAgentInstructions stays concise, includes In-Flo MCP tools, and excludes RAG and T3-only tools", () => {
  const text = buildAcpAgentInstructions({
    harness: "Antigravity",
    workspacePath: "D:/Projects/In-Flo",
    model: "gemini-2.5-pro",
    approvalPolicy: "auto-edits",
  })

  assert.match(text, /Antigravity/)
  assert.match(text, /Auto-edits/)
  assert.match(text, /D:\/Projects\/In-Flo/)
  assert.match(text, /<runtime_info>/)
  assert.match(text, /html_render/)
  assert.match(text, /thread_search/)
  assert.match(text, /thread_list/)
  assert.match(text, /thread_read/)
  assert.match(text, /thread_organize/)

  for (const forbidden of [
    ...T3_ONLY_TERMS,
    "search_documents",
    "list_documents",
    "save_to_document_bank",
  ]) {
    assert.equal(text.includes(forbidden), false, `ACP prompt must not mention ${forbidden}`)
  }

  assert.ok(
    utf8ByteLength(text) <= INFLO_ACP_INSTRUCTIONS_MAX_BYTES,
    `ACP instructions exceeded budget: ${utf8ByteLength(text)} > ${INFLO_ACP_INSTRUCTIONS_MAX_BYTES}`
  )
})

test("buildCodexDeveloperInstructionArgs produces valid -c arg under Codex cap", () => {
  const args = buildCodexDeveloperInstructionArgs({ workspacePath: "D:/Projects/In-Flo" })
  assert.equal(args.length, 2)
  assert.equal(args[0], "-c")
  assert.ok(args[1].startsWith("developer_instructions=\""))
  const parsed = JSON.parse(args[1].slice("developer_instructions=".length)) as string
  assert.match(parsed, /Codex/)
  assert.ok(utf8ByteLength(parsed) <= INFLO_CODEX_INSTRUCTIONS_MAX_BYTES)
})

test("buildAcpSessionNewInstructionFields uses native Antigravity _meta when advertised", () => {
  const native = buildAcpSessionNewInstructionFields({
    driver: "antigravity",
    agentName: "Antigravity",
    initRes: {
      agentCapabilities: {
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
    },
    workspacePath: "D:/Projects/In-Flo",
  })

  assert.equal(native.deliveredNatively, true)
  const meta = native.extraParams._meta as {
    antigravity: { systemPrompt: { append: string } }
  }
  assert.match(meta.antigravity.systemPrompt.append, /Antigravity/)

  const fallback = buildAcpSessionNewInstructionFields({
    driver: "antigravity",
    agentName: "Antigravity",
    initRes: { agentCapabilities: {} },
    workspacePath: "D:/Projects/In-Flo",
  })
  assert.equal(fallback.deliveredNatively, false)
  assert.deepEqual(fallback.extraParams, {})
})

test("buildAcpSessionNewInstructionFields uses standard ACP systemPrompt when advertised", () => {
  const res = buildAcpSessionNewInstructionFields({
    driver: "opencode",
    agentName: "OpenCode",
    initRes: {
      agentCapabilities: {
        sessionCapabilities: { systemPrompt: true },
      },
    },
    workspacePath: "D:/Projects/In-Flo",
  })

  assert.equal(res.deliveredNatively, true)
  const sp = res.extraParams.systemPrompt as {
    mode: string
    content: Array<{ type: string; text: string }>
  }
  assert.equal(sp.mode, "append")
  assert.equal(sp.content.length, 1)
  assert.equal(sp.content[0].type, "text")
  assert.match(sp.content[0].text, /OpenCode/)
})

test("wrapAcpPromptWithInstructions wraps first turn, skips unchanged, and preserves slash commands", () => {
  const instructions = buildAcpAgentInstructions({
    harness: "Claude Code",
    workspacePath: "D:/Projects/In-Flo",
  })

  // Leading slash commands must never be wrapped
  const slash = wrapAcpPromptWithInstructions({
    prompt: "  /compact",
    instructions,
    previousInstructions: null,
  })
  assert.equal(slash.text, "  /compact")
  assert.equal(slash.delivered, null)

  // First normal turn wraps
  const first = wrapAcpPromptWithInstructions({
    prompt: "Fix the bug",
    instructions,
    previousInstructions: null,
  })
  assert.match(first.text, /^<in_flo_instructions>\n[\s\S]+\n<\/in_flo_instructions>\n\n<user_request>\nFix the bug\n<\/user_request>$/)
  assert.equal(first.delivered, instructions)

  // Unchanged second turn does not re-wrap
  const second = wrapAcpPromptWithInstructions({
    prompt: "Now add tests",
    instructions,
    previousInstructions: first.delivered,
  })
  assert.equal(second.text, "Now add tests")
  assert.equal(second.delivered, null)

  // Changed instructions re-wrap
  const updatedInstructions = buildAcpAgentInstructions({
    harness: "Claude Code",
    workspacePath: "D:/Projects/In-Flo",
    approvalPolicy: "auto-all",
  })
  const third = wrapAcpPromptWithInstructions({
    prompt: "Run the suite",
    instructions: updatedInstructions,
    previousInstructions: first.delivered,
  })
  assert.match(third.text, /<in_flo_instructions>/)
  assert.equal(third.delivered, updatedInstructions)
})
