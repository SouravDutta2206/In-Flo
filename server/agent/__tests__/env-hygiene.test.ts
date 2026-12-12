import assert from "node:assert/strict"
import test from "node:test"
import {
  expandWindowsEnvVars,
  parseSentinelPathOutput,
  parseWindowsRegQueryPath,
  refreshSystemPathCache,
} from "@/server/agent/auth/credentials/env-hygiene"

test("expandWindowsEnvVars resolves case-insensitive Windows placeholders", () => {
  const expanded = expandWindowsEnvVars("%localappdata%\\Programs\\OpenAI\\Codex\\bin;%MISSING%\\bin", {
    LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
  })
  assert.equal(expanded, "C:\\Users\\dev\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin;%MISSING%\\bin")
})

test("parseWindowsRegQueryPath parses REG_EXPAND_SZ output, expands vars, and dedupes", () => {
  const sample = [
    "",
    "HKEY_CURRENT_USER\\Environment",
    '    Path    REG_EXPAND_SZ    %LOCALAPPDATA%\\Programs\\OpenAI\\Codex\\bin;"D:\\Programs\\Node";C:\\Users\\dev\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin;',
    "",
  ].join("\r\n")

  const dirs = parseWindowsRegQueryPath(sample, {
    LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
  })
  assert.deepEqual(dirs, [
    "C:\\Users\\dev\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin",
    "D:\\Programs\\Node",
  ])
})

test("parseSentinelPathOutput ignores shell banner noise and dedupes POSIX entries", () => {
  const sample =
    "Welcome to bash!\n__INFLO_PATH_START__/home/dev/.local/bin:/usr/local/bin:/home/dev/.local/bin__INFLO_PATH_END__\nbye\n"
  const dirs = parseSentinelPathOutput(sample, ":")
  assert.deepEqual(dirs, ["/home/dev/.local/bin", "/usr/local/bin"])
})

test("refreshSystemPathCache returns live OS PATH directories", async () => {
  const dirs = await refreshSystemPathCache({ force: true })
  assert.ok(Array.isArray(dirs))
  assert.ok(dirs.length > 0, "expected at least one existing directory from live OS PATH")
})
