import fs from "node:fs"
import { runtimeHomedir, runtimePathJoin } from "@/server/agent/auth/credentials/env-hygiene"
import { resolveWorkspacePath } from "@/server/workspace/access/workspace-guard"
import type { AgentSlashCommand } from "@/shared/contracts/agents/configuration"

function isSafePathSegment(segment: string): boolean {
  return Boolean(segment) && segment !== "." && segment !== ".." && !/[\\/\0]/.test(segment)
}

interface EnabledCodexPlugin {
  plugin: string
  marketplace: string
}

interface SkillInterfaceMeta {
  displayName?: string
  shortDescription?: string
}

function parseEnabledCodexPlugins(configToml: string): {
  hasPluginEntries: boolean
  enabled: Map<string, EnabledCodexPlugin>
} {
  const enabled = new Map<string, EnabledCodexPlugin>()
  let hasPluginEntries = false
  let current: EnabledCodexPlugin | null = null

  for (const rawLine of configToml.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const sectionMatch = /^\[(.+)\]$/.exec(line)
    if (sectionMatch) {
      const pluginMatch = /^plugins\."([^"@]+)@([^"]+)"$/.exec(sectionMatch[1]!.trim())
      if (pluginMatch) {
        const plugin = pluginMatch[1]!.toLowerCase()
        const marketplace = pluginMatch[2]!
        hasPluginEntries = true
        current = isSafePathSegment(plugin) && isSafePathSegment(marketplace) ? { plugin, marketplace } : null
      } else {
        current = null
      }
      continue
    }
    if (current && /^enabled\s*=\s*true\b/i.test(line)) {
      enabled.set(current.plugin, current)
    }
  }

  return { hasPluginEntries, enabled }
}

function readOpenAiSkillYaml(yamlPath: string): SkillInterfaceMeta {
  try {
    if (!fs.existsSync(yamlPath)) return {}
    const text = fs.readFileSync(yamlPath, "utf8")
    const displayMatch = /^\s*display_name:\s*(?:"([^"]+)"|'([^']+)'|(.+))$/m.exec(text)
    const descMatch = /^\s*short_description:\s*(?:"([^"]+)"|'([^']+)'|(.+))$/m.exec(text)
    const displayName = (displayMatch?.[1] ?? displayMatch?.[2] ?? displayMatch?.[3])?.trim()
    const shortDescription = (descMatch?.[1] ?? descMatch?.[2] ?? descMatch?.[3])?.trim()
    return {
      ...(displayName ? { displayName } : {}),
      ...(shortDescription ? { shortDescription } : {}),
    }
  } catch {
    return {}
  }
}

function findPluginSkillYaml(
  codexHome: string,
  marketplace: string,
  plugin: string,
  skill: string
): string | null {
  if (!isSafePathSegment(marketplace) || !isSafePathSegment(plugin) || !isSafePathSegment(skill)) {
    return null
  }
  const cacheRoot = runtimePathJoin(codexHome, "plugins", "cache")
  try {
    const pluginDir = resolveWorkspacePath(cacheRoot, runtimePathJoin(marketplace, plugin))
    if (!fs.existsSync(pluginDir)) return null
    const versions = fs.readdirSync(pluginDir).sort().reverse()
    for (const ver of versions) {
      if (!isSafePathSegment(ver)) continue
      const candidate = resolveWorkspacePath(
        cacheRoot,
        runtimePathJoin(marketplace, plugin, ver, "skills", skill, "agents", "openai.yaml")
      )
      if (fs.existsSync(candidate)) return candidate
    }
  } catch {
    /* ignore */
  }
  return null
}

function findLocalSkillMeta(
  codexHome: string,
  skillName: string,
  workspacePath?: string
): { meta: SkillInterfaceMeta; skillSource?: "system" | "personal" | "project" } {
  if (!isSafePathSegment(skillName)) return { meta: {} }
  const candidates: Array<{ root: string; relDir: string; source: "project" | "personal" | "system" }> = [
    ...(workspacePath
      ? [
          {
            root: workspacePath,
            relDir: runtimePathJoin(".codex", "skills", skillName),
            source: "project" as const,
          },
        ]
      : []),
    { root: codexHome, relDir: runtimePathJoin("skills", skillName), source: "personal" },
    { root: codexHome, relDir: runtimePathJoin("skills", ".system", skillName), source: "system" },
  ]
  for (const { root, relDir, source } of candidates) {
    try {
      const dir = resolveWorkspacePath(root, relDir)
      if (fs.existsSync(dir)) {
        const yamlPath = resolveWorkspacePath(root, runtimePathJoin(relDir, "agents", "openai.yaml"))
        return {
          meta: readOpenAiSkillYaml(yamlPath),
          skillSource: source,
        }
      }
    } catch {
      /* ignore */
    }
  }
  return { meta: {} }
}

/**
 * Enriches Codex ACP slash commands using local `~/.codex/config.toml` and `agents/openai.yaml`:
 * - Drops cached plugin skills (`plugin:skill`) whose plugin is not enabled in `config.toml`
 * - Populates `displayName`, `shortDescription`, and `skillSource` (`app` / `system` / `personal` / `project`)
 */
export function enrichCodexSlashCommands(
  commands: readonly AgentSlashCommand[],
  opts?: { codexHome?: string; workspacePath?: string }
): AgentSlashCommand[] {
  const codexHome = opts?.codexHome || process.env.CODEX_HOME || runtimePathJoin(runtimeHomedir(), ".codex")
  let pluginConfig: { hasPluginEntries: boolean; enabled: Map<string, EnabledCodexPlugin> } = {
    hasPluginEntries: false,
    enabled: new Map(),
  }
  try {
    const configPath = runtimePathJoin(codexHome, "config.toml")
    if (fs.existsSync(configPath)) {
      pluginConfig = parseEnabledCodexPlugins(fs.readFileSync(configPath, "utf8"))
    }
  } catch {
    /* ignore */
  }

  const out: AgentSlashCommand[] = []
  for (const cmd of commands) {
    if (cmd.kind !== "skill") {
      out.push(cmd)
      continue
    }

    const colonIdx = cmd.name.indexOf(":")
    if (colonIdx > 0) {
      const pluginName = cmd.name.slice(0, colonIdx).toLowerCase()
      const skillPart = cmd.name.slice(colonIdx + 1)
      const enabledPlugin = pluginConfig.enabled.get(pluginName)
      if (pluginConfig.hasPluginEntries && !enabledPlugin) continue

      const yamlPath = enabledPlugin
        ? findPluginSkillYaml(codexHome, enabledPlugin.marketplace, enabledPlugin.plugin, skillPart)
        : null
      const meta = yamlPath ? readOpenAiSkillYaml(yamlPath) : {}
      out.push({
        ...cmd,
        ...(meta.displayName ? { displayName: meta.displayName } : {}),
        ...(meta.shortDescription ? { description: meta.shortDescription } : {}),
        skillSource: "app",
      })
      continue
    }

    const { meta, skillSource } = findLocalSkillMeta(codexHome, cmd.name, opts?.workspacePath)
    out.push({
      ...cmd,
      ...(meta.displayName ? { displayName: meta.displayName } : {}),
      ...(meta.shortDescription ? { description: meta.shortDescription } : {}),
      ...(skillSource ? { skillSource } : {}),
    })
  }

  return out
}
