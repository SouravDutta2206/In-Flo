import { Transform } from "node:stream"
import { spawn, type ChildProcess } from "node:child_process"
import { Readable, Writable } from "node:stream"

export function isWindowsBatchFile(executablePath: string): boolean {
  if (process.platform !== "win32") return false
  const lower = executablePath.toLowerCase()
  return lower.endsWith(".cmd") || lower.endsWith(".bat")
}

const WINDOWS_SHELL_META_CHARS = /([()\][%!^"`<>&|;, *?])/g

function escapeWindowsMetaChars(value: string): string {
  return value.replace(WINDOWS_SHELL_META_CHARS, "^$1")
}

/**
 * Escape a dynamic argument for Windows `cmd.exe /d /s /c` + target `CommandLineToArgvW`.
 * Matches cross-spawn: C-runtime quote escaping followed by `^` before every cmd.exe
 * metacharacter — doubled when invoking a `.cmd`/`.bat` file because batch `%*` re-parses args.
 */
export function escapeWindowsShellArg(arg: string, doubleEscape = false): string {
  let escaped = arg.replace(/(\\*)"/g, '$1$1\\"')
  escaped = escaped.replace(/(\\*)$/, "$1$1")
  escaped = `"${escaped}"`
  escaped = escapeWindowsMetaChars(escaped)
  if (doubleEscape) {
    escaped = escapeWindowsMetaChars(escaped)
  }
  return escaped
}

export interface LineScanner {
  push: (chunk: string) => void
  flush: () => void
}

/**
 * Line-buffered UTF-8 scanner that emits only complete lines (and flushes any remainder on EOF),
 * preventing OAuth URLs or protocol lines split across pipe chunks from being truncated.
 */
export function createLineScanner(onLine: (line: string) => void): LineScanner {
  let pending = ""
  return {
    push: (chunk: string) => {
      pending += chunk
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ""
      for (const line of lines) {
        onLine(line)
      }
    },
    flush: () => {
      if (pending.length > 0) {
        const rest = pending
        pending = ""
        onLine(rest)
      }
    },
  }
}

/**
 * Always drains `child.stderr` (preventing Windows 4 KB pipe buffer deadlocks) while keeping a
 * bounded rolling tail of recent non-empty lines for diagnostics.
 */
export function attachStderrTail(
  child: ChildProcess,
  maxLines = 200
): { getTail: (lines?: number) => string } {
  const lines: string[] = []
  const scanner = createLineScanner((line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    lines.push(trimmed)
    if (lines.length > maxLines) {
      lines.splice(0, lines.length - maxLines)
    }
  })
  child.stderr?.on("data", (chunk: Buffer) => scanner.push(chunk.toString("utf-8")))
  child.stderr?.on("end", () => scanner.flush())
  return {
    getTail: (count = 30) => lines.slice(-count).join("\n"),
  }
}

function attachSafeChildListeners(child: ChildProcess): void {
  // Prevent unhandled EventEmitter 'error' events (ENOENT, EPIPE, EOF) from crashing Node
  child.on("error", () => {})
  child.stdin?.on("error", () => {})
  child.stdout?.on("error", () => {})
  child.stderr?.on("error", () => {})
}

/**
 * Spawn a cross-platform child process cleanly (handling Windows .cmd/.bat shims
 * with proper cmd.exe argument quoting, and POSIX detached process groups for
 * reliable tree teardown).
 * Always attaches baseline error listeners on the process and stdio pipes so an
 * async ENOENT or EPIPE never crashes Node with an uncaughtException.
 */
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
  const needsCmdWrapper = isBatch || isBareCommand

  let child: ChildProcess
  if (needsCmdWrapper) {
    const comspec = process.env.ComSpec || "cmd.exe"
    // Preserve raw shell command strings when a caller passes `command: "npm test", args: []`
    const isRawShellString = isBareCommand && !isBatch && args.length === 0 && /\s/.test(command)
    const cmdLine = isRawShellString
      ? `"${command}"`
      : `"${[
          escapeWindowsMetaChars(command),
          ...args.map((a) => escapeWindowsShellArg(a, isBatch)),
        ].join(" ")}"`
    child = spawn(comspec, ["/d", "/s", "/c", cmdLine], {
      cwd: options.cwd,
      env: options.env,
      stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: true,
      detached: false,
    })
  } else {
    child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
      detached: isWin ? false : (options.detached ?? true),
    })
  }

  attachSafeChildListeners(child)
  return child
}

/**
 * Execute a short-lived cross-platform command (safe for Windows .cmd/.bat shims
 * and executable paths containing spaces) with timeout and tree cleanup.
 */
export async function execCrossPlatform(
  command: string,
  args: string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    timeoutMs?: number
    maxBufferBytes?: number
  } = {}
): Promise<{ stdout: string; stderr: string }> {
  const timeoutMs = options.timeoutMs ?? 15_000
  const maxBufferBytes = options.maxBufferBytes ?? 2 * 1024 * 1024
  const child = spawnCrossPlatform(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  })

  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    let stdout = ""
    let stderr = ""
    let settled = false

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

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < maxBufferBytes) {
        stdout += chunk.toString("utf-8")
      }
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < maxBufferBytes) {
        stderr += chunk.toString("utf-8")
      }
    })
    child.once("error", (err) => {
      finish(() => reject(err))
    })
    child.once("close", (code) => {
      if (code === 0) {
        finish(() => resolve({ stdout, stderr }))
      } else {
        finish(() =>
          reject(
            new Error(
              stderr.trim() || stdout.trim() || `Command exited with code ${code ?? "null"}`
            )
          )
        )
      }
    })
  })
}

/**
 * Race an async operation against child spawn errors and premature exit so callers
 * fail fast with a clear message instead of hanging until timeout.
 */
export function raceWithChildError<T>(
  child: ChildProcess,
  promise: Promise<T>,
  label = "Agent process"
): Promise<T> {
  if (child.exitCode !== null) {
    promise.catch(() => {})
    return Promise.reject(
      new Error(`${label} already exited (code=${child.exitCode}).`)
    )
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
    const onError = (err: Error) => {
      finish(() => reject(new Error(`${label} failed to start: ${err.message}`)))
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(() =>
        reject(
          new Error(
            `${label} exited before responding (code=${code ?? "null"}, signal=${signal ?? "null"}).`
          )
        )
      )
    }
    child.once("error", onError)
    child.once("exit", onExit)

    promise.then(
      (val) => finish(() => resolve(val)),
      (err) => finish(() => reject(err))
    )
  })
}

/**
 * Gracefully close stdin and wait up to `graceMs`, then forcibly tear down the
 * entire process tree (`taskkill /pid <pid> /t /f` on Windows; negative PID group kill on POSIX).
 */
export async function killChildProcessTree(
  child: ChildProcess,
  graceMs = 3_000
): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.killed) {
    return
  }

  try {
    child.stdin?.end()
  } catch {
    // ignore
  }

  const exitedGracefully = await new Promise<boolean>((resolve) => {
    if (child.exitCode !== null) {
      resolve(true)
      return
    }
    const timer = setTimeout(() => {
      child.removeListener("exit", onExit)
      resolve(false)
    }, graceMs)
    const onExit = () => {
      clearTimeout(timer)
      resolve(true)
    }
    child.once("exit", onExit)
  })

  if (exitedGracefully || child.exitCode !== null || !child.pid) {
    return
  }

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
          // ignore
        }
        resolve()
      })
      killer.once("close", () => resolve())
    })
    return
  }

  // POSIX process-group SIGTERM -> SIGKILL
  try {
    process.kill(-child.pid, "SIGTERM")
  } catch {
    try {
      child.kill("SIGTERM")
    } catch {
      return
    }
  }

  await new Promise<void>((resolve) => {
    if (child.exitCode !== null) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL")
      } catch {
        try {
          child.kill("SIGKILL")
        } catch {
          // ignore
        }
      }
      resolve()
    }, 2_000)
    child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/**
 * Convert a Node.js ChildProcess's stdin/stdout into Web Streams compatible with
 * `@agentclientprotocol/sdk`'s `ndJsonStream(output, input)`.
 */
export function childStdioToWebStreams(
  child: ChildProcess,
  opts?: { dropStdoutPrefix?: string }
): {
  output: WritableStream<Uint8Array>
  input: ReadableStream<Uint8Array>
} {
  if (!child.stdin || !child.stdout) {
    throw new Error("Child process does not have piped stdin/stdout")
  }
  const output = Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>
  if (!opts?.dropStdoutPrefix) {
    const input = Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>
    return { output, input }
  }

  // Filter non-JSON stdout banner lines (e.g. Antigravity auth link lines) before NDJSON parsing
  const prefix = opts.dropStdoutPrefix
  let pending = ""
  const filter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      pending += chunk.toString("utf-8")
      const lines = pending.split("\n")
      pending = lines.pop() ?? ""
      for (const line of lines) {
        if (!line.startsWith(prefix)) {
          this.push(`${line}\n`)
        }
      }
      callback()
    },
    flush(callback) {
      if (pending && !pending.startsWith(prefix)) {
        this.push(pending)
      }
      pending = ""
      callback()
    },
  })
  child.stdout.pipe(filter)
  const input = Readable.toWeb(filter) as unknown as ReadableStream<Uint8Array>
  return { output, input }
}
