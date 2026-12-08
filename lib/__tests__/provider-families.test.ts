import assert from "node:assert/strict"
import test from "node:test"
import { formatAcpModelDisplayName } from "@/lib/provider-families"

test("formatAcpModelDisplayName strips provider prefix for OpenCode models", () => {
  assert.equal(
    formatAcpModelDisplayName("OpenCode API / Big Pickle", "opencode/big-pickle", "acp:opencode"),
    "Big Pickle"
  )
  assert.equal(
    formatAcpModelDisplayName(
      "DeepSeek / DeepSeek V4 Pro",
      "deepseek/deepseek-v4-pro",
      "acp:opencode",
      "opencode"
    ),
    "DeepSeek V4 Pro"
  )
  assert.equal(
    formatAcpModelDisplayName(
      "OpenCode API / MiMo-V2.6-Flash Free",
      "opencode/mimo-v2.6-flash-free",
      "custom-id",
      "opencode"
    ),
    "MiMo-V2.6-Flash Free"
  )
})

test("formatAcpModelDisplayName preserves nested slashes and handles edge cases", () => {
  assert.equal(
    formatAcpModelDisplayName(
      "OpenRouter / Meta / Llama 3",
      "openrouter/meta/llama-3",
      "acp:opencode"
    ),
    "Meta / Llama 3"
  )
  assert.equal(
    formatAcpModelDisplayName("Big Pickle", "opencode/big-pickle", "acp:opencode"),
    "Big Pickle"
  )
  assert.equal(
    formatAcpModelDisplayName("OpenCode API / ", "opencode/big-pickle", "acp:opencode"),
    "OpenCode API /"
  )
  assert.equal(
    formatAcpModelDisplayName("", "opencode/big-pickle", "acp:opencode"),
    "opencode/big-pickle"
  )
  assert.equal(
    formatAcpModelDisplayName(undefined, "opencode/big-pickle", "acp:opencode"),
    "opencode/big-pickle"
  )
})

test("formatAcpModelDisplayName does not strip prefixes for non-OpenCode ACP agents", () => {
  assert.equal(
    formatAcpModelDisplayName("Gemini / Pro", "gemini-pro", "acp:antigravity", "antigravity"),
    "Gemini / Pro"
  )
  assert.equal(
    formatAcpModelDisplayName("Claude Sonnet 4", "claude-sonnet-4", "acp:claude", "claude"),
    "Claude Sonnet 4"
  )
})
