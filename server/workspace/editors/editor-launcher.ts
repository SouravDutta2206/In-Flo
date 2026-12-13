import path from "node:path"
import { spawn, type SpawnOptions } from "node:child_process"
import type { EditorSpec } from "@/server/workspace/editors/editor-registry"
import { IS_WIN } from "@/server/workspace/editors/editor-registry"

export function cleanSpawnEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

function spawnDetached(command: string, args: string[], opts: SpawnOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      const child = spawn(command, args, { detached: true, stdio: "ignore", ...opts })
      child.once("error", reject)
      child.once("spawn", () => {
        child.unref()
        resolve()
      })
    } catch (err) {
      reject(err)
    }
  })
}

export async function launchExplorer(
  targetAbs: string,
  isFile: boolean,
  reveal: boolean,
  env: NodeJS.ProcessEnv
): Promise<void> {
  if (IS_WIN) {
    const exe = path.join(process.env.SYSTEMROOT || process.env.windir || "C:\\Windows", "explorer.exe")
    const winTarget = targetAbs.replace(/\//g, "\\")
    if (reveal && isFile)
      return spawnDetached(exe, [`/select,"${winTarget}"`], { env, windowsVerbatimArguments: true })
    return spawnDetached(exe, [isFile ? path.dirname(winTarget) : winTarget], { env })
  }
  const folder = isFile ? path.dirname(targetAbs) : targetAbs
  return process.platform === "darwin"
    ? spawnDetached("open", reveal && isFile ? ["-R", targetAbs] : [folder], { env })
    : spawnDetached("xdg-open", [folder], { env })
}

const WINDOWS_CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g

function escapeWindowsCmdArg(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`
  return quoted.replace(WINDOWS_CMD_META_CHARS, "^$1")
}

export async function launchEditorExecutable(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<void> {
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(executable)) {
    const cmdLine = [escapeWindowsCmdArg(executable), ...args.map(escapeWindowsCmdArg)].join(" ")
    return spawnDetached(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmdLine], {
      env,
      windowsHide: true,
      windowsVerbatimArguments: true,
    })
  }
  return spawnDetached(executable, args, { env, windowsHide: true })
}

export function buildEditorArgs(
  spec: EditorSpec,
  targetAbs: string,
  root: string,
  isFile: boolean,
  line: number | null
): string[] {
  const positioned = isFile && line !== null ? `${targetAbs}:${line}` : targetAbs
  if (spec.launchStyle === "direct-path") return [positioned]
  if (spec.launchStyle === "goto")
    return !isFile ? ["--new-window", targetAbs] : line !== null ? ["--goto", positioned] : [targetAbs]
  return isFile && line !== null ? [root, "--line", String(line), targetAbs] : [targetAbs]
}
