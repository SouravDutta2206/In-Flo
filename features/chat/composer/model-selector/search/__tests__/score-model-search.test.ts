import test from "node:test"
import assert from "node:assert/strict"
import { scoreModelSearch } from "../score-model-search"

test("model search prioritizes exact matches and handles custom agent labels", () => {
  const model = {
    name: "Sample",
    provider: "acp:agent",
    model_id: "model-123",
    capabilities: { input: [], output: [] },
  }
  const score = (query: string, favorite = false) =>
    scoreModelSearch(model, query, favorite, { "acp:agent": "Local assistant" })
  assert.ok(score(" SAMPLE ") > score("sam"))
  assert.ok(score("sam", true) > score("sam"))
  assert.ok(score("assistant") > 0)
  assert.equal(score("unknown", true), -1)
})
