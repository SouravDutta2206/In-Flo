import { Readable, Transform, Writable } from "node:stream"
import { spawn, type ChildProcess } from "node:child_process"

export function isWindowsBatchFile(executablePath: string): boolean {
  if (process.platform !== "win32") return false
  const lower = executablePath.toLowerCase()
  return lower.endsWith(".cmd") || lower.endsWith(".bat")
}

const WINDOWS_SHELL_META_CHARS = /([()\][%!^"`<>&|;, *?])/g
const escapeWindowsMetaChars = (value: string) => value.replace(WINDOWS_SHELL_META_CHARS, "^$1")

export function escapeWindowsShellArg(arg: string, doubleEscape = false): string {
  let escaped = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`
  escaped = escapeWindowsMetaChars(escaped)
  return doubleEscape ? escapeWindowsMetaChars(escaped) : escaped
}

export interface LineScanner {
  push: (chunk: string) => void
  flush: () => void
}

export function createLineScanner(onLine: (line: string) => void): LineScanner {
  let pending = ""
  return {
    push: (chunk: string) => {
      pending += chunk
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ""
      for (const line of lines) onLine(line)
    },
    flush: () => {
      if (!pending) return
      const rest = pending
      pending = ""
      onLine(rest)
    },
  }
}

/** Always drains `child.stderr` (preventing Windows 4 KB pipe deadlocks) with a bounded tail. */
export function attachStderrTail(
  child: ChildProcess,
  maxLines = 200
): { getTail: (lines?: number) => string } {
  const lines: string[] = []
  const scanner = createLineScanner((line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    lines.push(trimmed)
    if (lines.length > maxLines) lines.splice(0, lines.length - maxLines)
  })
  child.stderr?.on("data", (chunk: Buffer) => scanner.push(chunk.toString("utf-8")))
  child.stderr?.on("end", () => scanner.flush())
  return { getTail: (count = 30) => lines.slice(-count).join("\n") }
}

export function spawnCrossPlatform(
  command: string,
  args: string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    stdio?: ["pipe" | "ignore", "pipe" | "ignore", "pipe" | "ignore"]
    detached?: boolean
  }
): ChildProcess {
  const isWin = process.platform === "win32"
  const isBatch = isWin && isWindowsBatchFile(command)
  const isBareCommand = isWin && !command.includes("\\") && !command.includes("/")
  const stdio = options.stdio ?? ["pipe", "pipe", "pipe"]

  let child: ChildProcess
  if (isBatch || isBareCommand) {
    const isRawShellString = isBareCommand && !isBatch && args.length === 0 && /\s/.test(command)
    const cmdLine = isRawShellString
      ? `"${command}"`
      : `"${[escapeWindowsMetaChars(command), ...args.map((a) => escapeWindowsShellArg(a, isBatch))].join(" ")}"`
    child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmdLine], {
      cwd: options.cwd,
      env: options.env,
      stdio,
      windowsHide: true,
      windowsVerbatimArguments: true,
      detached: false,
    })
  } else {
    child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio,
      windowsHide: true,
      shell: false,
      detached: isWin ? false : (options.detached ?? true),
    })
  }

  child.on("error", () => {})
  child.stdin?.on("error", () => {})
  child.stdout?.on("error", () => {})
  child.stderr?.on("error", () => {})
  return child
}

export async function execCrossPlatform(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxBufferBytes?: number } = {}
): Promise<{ stdout: string; stderr: string }> {
  const timeoutMs = options.timeoutMs ?? 15_000
  const maxBufferBytes = options.maxBufferBytes ?? 2 * 1024 * 1024
  const child = spawnCrossPlatform(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  })

  return new Promise((resolve, reject) => {
    let stdout = "",
      stderr = "",
      settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const timer = setTimeout(() => {
      void killChildProcessTree(child, 500)
      finish(() => reject(new Error(`Command timed out after ${timeoutMs}ms`)))
    }, timeoutMs)

    child.stdout?.on("data", (c: Buffer) => {
      if (stdout.length < maxBufferBytes) stdout += c.toString("utf-8")
    })
    child.stderr?.on("data", (c: Buffer) => {
      if (stderr.length < maxBufferBytes) stderr += c.toString("utf-8")
    })
    child.once("error", (err) => finish(() => reject(err)))
    child.once("close", (code) =>
      code === 0
        ? finish(() => resolve({ stdout, stderr }))
        : finish(() =>
            reject(new Error(stderr.trim() || stdout.trim() || `Command exited with code ${code ?? "null"}`))
          )
    )
  })
}

export function raceWithChildError<T>(
  child: ChildProcess,
  promise: Promise<T>,
  label = "Agent process"
): Promise<T> {
  if (child.exitCode !== null) {
    promise.catch(() => {})
    return Promise.reject(new Error(`${label} already exited (code=${child.exitCode}).`))
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      child.removeListener("error", onError)
      child.removeListener("exit", onExit)
      fn()
    }
    const onError = (err: Error) =>
      finish(() => reject(new Error(`${label} failed to start: ${err.message}`)))
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(() =>
        reject(
          new Error(`${label} exited before responding (code=${code ?? "null"}, signal=${signal ?? "null"}).`)
        )
      )
    child.once("error", onError)
    child.once("exit", onExit)
    promise.then(
      (val) => finish(() => resolve(val)),
      (err) => finish(() => reject(err))
    )
  })
}

export async function killChildProcessTree(child: ChildProcess, graceMs = 3_000): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.killed) return
  try {
    child.stdin?.end()
  } catch {
    /* ignore */
  }

  const waitExit = (ms: number) =>
    new Promise<boolean>((resolve) => {
      if (child.exitCode !== null) return resolve(true)
      const onExit = () => {
        clearTimeout(timer)
        resolve(true)
      }
      const timer = setTimeout(() => {
        child.removeListener("exit", onExit)
        resolve(false)
      }, ms)
      child.once("exit", onExit)
    })

  if ((await waitExit(graceMs)) || child.exitCode !== null || !child.pid) return

  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        windowsHide: true,
        stdio: "ignore",
      })
      killer.once("error", () => {
        try {
          child.kill("SIGKILL")
        } catch {
          /* ignore */
        }
        resolve()
      })
      killer.once("close", () => resolve())
    })
    return
  }

  const sendPosix = (sig: NodeJS.Signals): boolean => {
    try {
      process.kill(-child.pid!, sig)
      return true
    } catch {
      try {
        child.kill(sig)
        return true
      } catch {
        return false
      }
    }
  }
  if (!sendPosix("SIGTERM")) return
  if (!(await waitExit(2_000)) && child.pid) sendPosix("SIGKILL")
}

export function childStdioToWebStreams(
  child: ChildProcess,
  opts?: { dropStdoutPrefix?: string }
): { output: WritableStream<Uint8Array>; input: ReadableStream<Uint8Array> } {
  if (!child.stdin || !child.stdout) throw new Error("Child process does not have piped stdin/stdout")
  const output = Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>
  if (!opts?.dropStdoutPrefix) {
    return { output, input: Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array> }
  }
  const prefix = opts.dropStdoutPrefix
  let pending = ""
  const filter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      pending += chunk.toString("utf-8")
      const lines = pending.split("\n")
      pending = lines.pop() ?? ""
      for (const line of lines) if (!line.startsWith(prefix)) this.push(`${line}\n`)
      callback()
    },
    flush(callback) {
      if (pending && !pending.startsWith(prefix)) this.push(pending)
      pending = ""
      callback()
    },
  })
  child.stdout.pipe(filter)
  return { output, input: Readable.toWeb(filter) as unknown as ReadableStream<Uint8Array> }
}
