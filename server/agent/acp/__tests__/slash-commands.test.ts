import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { normalizeAcpAvailableCommands } from "@/server/agent/acp/configuration/config-options"
import { enrichCodexSlashCommands } from "@/server/agent/acp/configuration/codex-skills"

test("normalizeAcpAvailableCommands classifies skills, sets wireName, and deduplicates", () => {
  const normalized = normalizeAcpAvailableCommands({
    availableCommands: [
      { name: "/goal", description: "Autonomous goal", input: { hint: "objective" } },
      { name: "$refactor", description: "Refactor skill" },
      {
        name: "docs",
        description: "Docs skill",
        _meta: { "cognition.ai/category": "Skills" },
      },
      { name: "learn", description: "Skill dup", source: "skill" },
      { name: "learn", description: "Native learn" },
      { name: "bad/path", description: "Should be ignored" },
    ],
  })

  assert.deepEqual(normalized, [
    { name: "goal", description: "Autonomous goal", inputHint: "objective" },
    { name: "refactor", kind: "skill", wireName: "$refactor", description: "Refactor skill" },
    { name: "docs", kind: "skill", description: "Docs skill" },
    { name: "learn", description: "Native learn" },
  ])
})

test("enrichCodexSlashCommands filters unenabled plugins and loads openai.yaml display metadata", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-codex-skills-"))
  try {
    fs.writeFileSync(
      path.join(tmpHome, "config.toml"),
      [
        '[plugins."documents@openai-primary-runtime"]',
        "enabled = true",
        "",
        '[plugins."disabled-plug@openai-curated-remote"]',
        "enabled = false",
      ].join("\n")
    )
    const docYamlDir = path.join(
      tmpHome,
      "plugins",
      "cache",
      "openai-primary-runtime",
      "documents",
      "1.0.0",
      "skills",
      "documents",
      "agents"
    )
    fs.mkdirSync(docYamlDir, { recursive: true })
    fs.writeFileSync(
      path.join(docYamlDir, "openai.yaml"),
      'interface:\n  display_name: "Documents"\n  short_description: "Create and edit Word files"\n'
    )

    const sysYamlDir = path.join(tmpHome, "skills", ".system", "imagegen", "agents")
    fs.mkdirSync(sysYamlDir, { recursive: true })
    fs.writeFileSync(
      path.join(sysYamlDir, "openai.yaml"),
      'interface:\n  display_name: "Image Gen"\n  short_description: "Generate or edit images"\n'
    )

    const enriched = enrichCodexSlashCommands(
      [
        { name: "compact", description: "Compact" },
        { name: "documents:documents", kind: "skill", wireName: "$documents:documents" },
        { name: "openai-templates:budget", kind: "skill", wireName: "$openai-templates:budget" },
        { name: "disabled-plug:foo", kind: "skill", wireName: "$disabled-plug:foo" },
        { name: "imagegen", kind: "skill", wireName: "$imagegen" },
      ],
      { codexHome: tmpHome }
    )

    assert.deepEqual(enriched, [
      { name: "compact", description: "Compact" },
      {
        name: "documents:documents",
        kind: "skill",
        wireName: "$documents:documents",
        displayName: "Documents",
        description: "Create and edit Word files",
        skillSource: "app",
      },
      {
        name: "imagegen",
        kind: "skill",
        wireName: "$imagegen",
        displayName: "Image Gen",
        description: "Generate or edit images",
        skillSource: "system",
      },
    ])
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
  }
})

test("enrichCodexSlashCommands rejects traversal plugin names and outside-workspace skill paths", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-codex-traversal-"))
  const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-codex-ws-"))
  try {
    fs.writeFileSync(
      path.join(tmpHome, "config.toml"),
      ['[plugins."../escape@../market"]', "enabled = true"].join("\n")
    )
    const outsideYamlDir = path.join(tmpWorkspace, "outside", "agents")
    fs.mkdirSync(outsideYamlDir, { recursive: true })
    fs.writeFileSync(
      path.join(outsideYamlDir, "openai.yaml"),
      'interface:\n  display_name: "Escaped"\n  short_description: "Should not load"\n'
    )

    const enriched = enrichCodexSlashCommands(
      [
        { name: "../escape:skill", kind: "skill" },
        { name: "../../outside", kind: "skill" },
      ],
      { codexHome: tmpHome, workspacePath: tmpWorkspace }
    )

    assert.deepEqual(enriched, [{ name: "../../outside", kind: "skill" }])
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true })
    fs.rmSync(tmpWorkspace, { recursive: true, force: true })
  }
})
