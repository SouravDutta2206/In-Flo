import type { EditorId, DetectedEditor } from "@/shared/contracts/editors"

type LaunchStyle = "goto" | "direct-path" | "line-column"
type RawSpec = readonly [
  Exclude<EditorId, "explorer">,
  string,
  readonly string[],
  LaunchStyle,
  (readonly string[])?,
  (readonly string[])?,
]
export interface EditorSpec {
  id: Exclude<EditorId, "explorer">
  label: string
  commands: readonly string[]
  launchStyle: LaunchStyle
  winInstallNames?: readonly string[]
  macAppNames?: readonly string[]
}

const RAW_SPECS: readonly RawSpec[] = [
  ["cursor", "Cursor", ["cursor"], "goto", ["cursor", "Cursor"]],
  [
    "antigravity",
    "Antigravity",
    ["antigravity-ide", "agy-ide", "antigravity"],
    "goto",
    ["Antigravity", "Antigravity IDE"],
    ["Antigravity IDE", "Antigravity"],
  ],
  ["vscode", "VS Code", ["code"], "goto", ["Microsoft VS Code"], ["Visual Studio Code"]],
  [
    "vscode-insiders",
    "VS Code Insiders",
    ["code-insiders"],
    "goto",
    ["Microsoft VS Code Insiders"],
    ["Visual Studio Code - Insiders"],
  ],
  ["windsurf", "Windsurf", ["windsurf"], "goto"],
  ["vscodium", "VSCodium", ["codium"], "goto"],
  ["zed", "Zed", ["zed", "zeditor"], "direct-path"],
  ["trae", "Trae", ["trae"], "goto"],
  ["kiro", "Kiro", ["kiro"], "goto"],
  [
    "idea",
    "IntelliJ IDEA",
    ["idea"],
    "line-column",
    ["IntelliJ IDEA", "IntelliJ IDEA Community Edition", "IntelliJ IDEA Ultimate"],
    ["IntelliJ IDEA", "IntelliJ IDEA CE", "IntelliJ IDEA Ultimate"],
  ],
  ["webstorm", "WebStorm", ["webstorm"], "line-column"],
  [
    "pycharm",
    "PyCharm",
    ["pycharm"],
    "line-column",
    ["PyCharm", "PyCharm Community Edition"],
    ["PyCharm", "PyCharm CE"],
  ],
  ["goland", "GoLand", ["goland"], "line-column"],
  ["rustrover", "RustRover", ["rustrover"], "line-column"],
  ["clion", "CLion", ["clion"], "line-column"],
  ["rider", "Rider", ["rider"], "line-column", ["JetBrains Rider", "Rider"], ["Rider", "JetBrains Rider"]],
  ["phpstorm", "PhpStorm", ["phpstorm"], "line-column"],
]

export const EDITOR_SPECS: readonly EditorSpec[] = RAW_SPECS.map(
  ([id, label, commands, launchStyle, winInstallNames, macAppNames]) => ({
    id,
    label,
    commands,
    launchStyle,
    winInstallNames,
    macAppNames,
  })
)
export const EDITOR_SPEC_BY_ID = new Map(EDITOR_SPECS.map((s) => [s.id, s]))
export const IS_WIN = process.platform === "win32"

export interface DiscoveryCache {
  editors: DetectedEditor[]
  executables: Map<EditorId, string>
  expiresAt: number
}
export interface DiscoveryContext {
  pathDirs: Array<{ dir: string; files: Set<string> }>
  winPathExts: string[]
  winRoots: string[]
  winDirListings: Map<string, string[]>
}
