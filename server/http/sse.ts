import { getRunManager, type LiveRun } from "@/server/agent/runs/run-manager"

const DEFAULT_SSE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
}
const TERMINAL_RUN_EVENTS = new Set(["run_complete", "run_error", "run_interrupted"])
const TEXT_ENCODER = new TextEncoder()
const KEEPALIVE_BYTES = TEXT_ENCODER.encode(": keepalive\n\n")

export interface SseStreamContext {
  send: (chunk: string) => void
  sendJson: (data: unknown, id?: string | number) => void
  close: () => void
  isClosed: () => boolean
  onCleanup: (fn: () => void) => void
}
export interface CreateSseResponseOptions {
  signal: AbortSignal
  headers?: Record<string, string>
  keepaliveMs?: number
  start: (ctx: SseStreamContext) => void | (() => void)
}

export function createSseResponse({
  signal,
  headers,
  keepaliveMs = 15_000,
  start,
}: CreateSseResponseOptions): Response {
  let cleanupStream: (() => void) | null = null

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false
      let keepalive: ReturnType<typeof setInterval> | null = null
      const cleanups: Array<() => void> = []

      const close = () => {
        if (closed) return
        closed = true
        if (keepalive !== null) {
          clearInterval(keepalive)
          keepalive = null
        }
        signal.removeEventListener("abort", close)
        for (const fn of cleanups.splice(0)) {
          try {
            fn()
          } catch {}
        }
        try {
          controller.close()
        } catch {}
      }

      cleanupStream = close
      if (signal.aborted) {
        close()
        return
      }

      const sendBytes = (bytes: Uint8Array) => {
        if (closed) return
        try {
          controller.enqueue(bytes)
        } catch {
          close()
        }
      }
      const send = (chunk: string) => {
        if (closed) return
        sendBytes(TEXT_ENCODER.encode(chunk))
      }
      const sendJson = (data: unknown, id?: string | number) =>
        send(`${id !== undefined ? `id: ${id}\n` : ""}data: ${JSON.stringify(data)}\n\n`)
      const onCleanup = (fn: () => void) => {
        if (closed) {
          try {
            fn()
          } catch {}
          return
        }
        cleanups.push(fn)
      }

      keepalive = setInterval(() => sendBytes(KEEPALIVE_BYTES), keepaliveMs)
      signal.addEventListener("abort", close, { once: true })
      try {
        const teardown = start({ send, sendJson, close, isClosed: () => closed, onCleanup })
        if (teardown) onCleanup(teardown)
      } catch (error) {
        close()
        throw error
      }
    },
    cancel() {
      cleanupStream?.()
    },
  })

  return new Response(stream, { headers: { ...DEFAULT_SSE_HEADERS, ...headers } })
}

export function streamLiveRunSse(liveRun: LiveRun, afterSeq: number, signal: AbortSignal): Response {
  return createSseResponse({
    signal,
    headers: { "X-Inflo-Run-Id": liveRun.runId },
    start(ctx) {
      const timers = new Set<ReturnType<typeof setTimeout>>()
      const scheduleClose = (delayMs: number, requireSettled: boolean) => {
        if (ctx.isClosed()) return
        const t = setTimeout(() => {
          timers.delete(t)
          if (!requireSettled || liveRun.settled) ctx.close()
        }, delayMs)
        timers.add(t)
      }
      ctx.onCleanup(() => {
        timers.forEach(clearTimeout)
        timers.clear()
      })
      const unsubscribe = getRunManager().subscribeRunEvents(liveRun, afterSeq, (entry) => {
        ctx.sendJson(entry.event, entry.seq)
        if (TERMINAL_RUN_EVENTS.has(entry.event.type)) scheduleClose(50, true)
      })
      if (liveRun.settled) scheduleClose(30, false)
      else void liveRun.done.finally(() => scheduleClose(30, false))
      return unsubscribe
    },
  })
}
