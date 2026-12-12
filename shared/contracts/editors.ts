export type EditorId =
  | "cursor"
  | "antigravity"
  | "vscode"
  | "vscode-insiders"
  | "windsurf"
  | "vscodium"
  | "zed"
  | "trae"
  | "kiro"
  | "idea"
  | "webstorm"
  | "pycharm"
  | "goland"
  | "rustrover"
  | "clion"
  | "rider"
  | "phpstorm"
  | "explorer"

export interface DetectedEditor {
  id: EditorId
  label: string
  command: string
}
