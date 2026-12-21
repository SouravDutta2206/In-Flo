import {
  countQueuedMessages,
  isThreadQueueHeld,
  listQueuedMessages,
  listThreadsWithQueuedMessages,
  updateRun,
} from "@/server/db"
import { BUILTIN_AGENT_ID, type AgentBackend } from "@/server/agent/backend"
import type {
  AgentStartupPhase,
  RunStatus,
  ThreadGoal,
  ThreadRunStatusSummary,
} from "@/shared/contracts/runs/status"
import type { RunEvent } from "@/shared/contracts/runs/events"
import type { WorkspaceSpace } from "@/shared/contracts/projects"

export const MAX_BUFFERED_EVENTS = 2_000
export const FINISHED_RUN_TTL_MS = 60_000
export interface BufferedRunEvent {
  seq: number
  event: RunEvent
  // Character offset of each subsequent sequence in a coalesced delta.
  deltaOffsets?: number[]
}

export interface LiveRun {
  runId: string
  threadId: string
  agentId: string
  provider?: string
  modelId?: string
  space?: WorkspaceSpace
  status: RunStatus
  abortController: AbortController
  backend: AgentBackend
  waitingForUser: boolean
  startupPhase: AgentStartupPhase | null
  startupAgentName: string | null
  events: BufferedRunEvent[]
  nextSeq: number
  maintenance?: boolean
  supportsGoal?: boolean
  settled: boolean
  subscribers: Set<(entry: BufferedRunEvent) => void>
  done: Promise<void>
}

const STARTUP_PHASE_CLEAR_EVENTS = new Set<RunEvent["type"]>([
  "text_delta",
  "thinking_delta",
  "tool_start",
  "plan_update",
  "ask_user",
  "run_complete",
  "run_error",
  "run_interrupted",
])

const buildStatusSummary = (
  threadId: string,
  activeRun: LiveRun | null,
  queuedCount: number,
  queueHeld: boolean,
  fallbackAgentId?: string
): ThreadRunStatusSummary => ({
  threadId,
  runId: activeRun?.runId ?? null,
  status: activeRun ? (activeRun.waitingForUser ? "waiting_input" : activeRun.status) : "idle",
  agentId: activeRun?.agentId ?? fallbackAgentId ?? BUILTIN_AGENT_ID,
  waitingForUser: activeRun?.waitingForUser ?? false,
  queuedCount,
  queueHeld,
  startupPhase: activeRun?.startupPhase ?? null,
  startupAgentName: activeRun?.startupAgentName ?? null,
})

export class RunEventBus {
  private readonly liveRunsByThread = new Map<string, LiveRun>()
  private readonly liveRunsById = new Map<string, LiveRun>()
  private readonly goals = new Map<string, ThreadGoal>()
  private readonly globalStatusSubscribers = new Set<(summary: ThreadRunStatusSummary) => void>()

  getGoal(threadId: string): ThreadGoal | undefined {
    return this.goals.get(threadId)
  }

  setGoal(threadId: string, goal?: ThreadGoal): void {
    if (goal) {
      this.goals.set(threadId, goal)
    } else if (!this.goals.delete(threadId)) {
      return
    }
    this.broadcastThreadStatus(threadId)
  }

  registerRun(liveRun: LiveRun): void {
    this.liveRunsByThread.set(liveRun.threadId, liveRun)
    this.liveRunsById.set(liveRun.runId, liveRun)
    this.broadcastThreadStatus(liveRun.threadId)
  }

  scheduleCleanup(liveRun: LiveRun): void {
    setTimeout(() => {
      if (this.liveRunsById.get(liveRun.runId) === liveRun) this.liveRunsById.delete(liveRun.runId)
      if (this.liveRunsByThread.get(liveRun.threadId) === liveRun)
        this.liveRunsByThread.delete(liveRun.threadId)
    }, FINISHED_RUN_TTL_MS).unref()
  }

  hasActiveRun(threadId: string): boolean {
    return Boolean(this.getActiveRunForThread(threadId))
  }

  getActiveRunForThread(threadId: string): LiveRun | null {
    const run = this.liveRunsByThread.get(threadId)
    return run && !run.settled ? run : null
  }

  getLiveRun(threadId: string, runId?: string | null): LiveRun | null {
    if (runId) {
      const byId = this.liveRunsById.get(runId)
      return byId?.threadId === threadId ? byId : null
    }
    return this.liveRunsByThread.get(threadId) ?? null
  }

  getLiveRunById(runId: string): LiveRun | null {
    return this.liveRunsById.get(runId) ?? null
  }

  listActiveRuns(agentIds?: Set<string>): LiveRun[] {
    return Array.from(this.liveRunsByThread.values()).filter(
      (r) => !r.settled && (!agentIds || agentIds.has(r.agentId))
    )
  }

  getGlobalStatusSnapshot(): ThreadRunStatusSummary[] {
    const map = new Map<string, ThreadRunStatusSummary>()
    for (const q of listThreadsWithQueuedMessages()) {
      map.set(q.threadId, buildStatusSummary(q.threadId, null, q.queuedCount, q.queueHeld, q.activeAgentId))
    }
    for (const run of this.liveRunsByThread.values()) {
      if (!run.settled) {
        const existing = map.get(run.threadId)
        map.set(
          run.threadId,
          buildStatusSummary(
            run.threadId,
            run,
            existing ? existing.queuedCount : 0,
            existing ? existing.queueHeld : isThreadQueueHeld(run.threadId)
          )
        )
      }
    }
    for (const [id, goal] of this.goals) {
      const summary = map.get(id) ?? buildStatusSummary(id, null, 0, false, goal.agentId)
      map.set(id, { ...summary, goal })
    }
    return Array.from(map.values())
  }

  subscribeGlobalStatus(listener: (summary: ThreadRunStatusSummary) => void): () => void {
    this.globalStatusSubscribers.add(listener)
    return () => {
      this.globalStatusSubscribers.delete(listener)
    }
  }

  broadcastThreadStatus(threadId: string, knownQueue?: { queuedCount: number; queueHeld: boolean }): void {
    if (this.globalStatusSubscribers.size === 0) return
    const summary = buildStatusSummary(
      threadId,
      this.getActiveRunForThread(threadId),
      knownQueue ? knownQueue.queuedCount : countQueuedMessages(threadId),
      knownQueue ? knownQueue.queueHeld : isThreadQueueHeld(threadId)
    )
    summary.goal = this.goals.get(threadId)
    for (const sub of this.globalStatusSubscribers) {
      try {
        sub(summary)
      } catch {
        /* ignore */
      }
    }
  }

  notifyWaitingForUser(runId: string, waiting: boolean): void {
    const run = this.liveRunsById.get(runId)
    if (!run || run.settled || run.waitingForUser === waiting) return
    run.waitingForUser = waiting
    run.status = waiting ? "waiting_input" : "running"
    if (run.threadId !== "ephemeral") updateRun(runId, { status: run.status })
    this.broadcastThreadStatus(run.threadId)
  }

  notifyQueueChanged(threadId: string): void {
    const run = this.getActiveRunForThread(threadId)
    if (run) {
      const queued = listQueuedMessages(threadId)
      const queueHeld = isThreadQueueHeld(threadId)
      this.pushEvent(run, {
        type: "queue_updated",
        queued,
        queueHeld,
      })
      this.broadcastThreadStatus(threadId, { queuedCount: queued.length, queueHeld })
      return
    }
    this.broadcastThreadStatus(threadId)
  }

  subscribeRunEvents(
    liveRun: LiveRun,
    afterSeq: number,
    listener: (entry: BufferedRunEvent) => void
  ): () => void {
    for (const entry of liveRun.events) {
      if (entry.seq > afterSeq) {
        try {
          const { seq, event, deltaOffsets } = entry
          if (deltaOffsets && (event.type === "text_delta" || event.type === "thinking_delta")) {
            const firstSeq = seq - deltaOffsets.length
            const offset = deltaOffsets[afterSeq - firstSeq] ?? 0
            listener({ seq, event: { ...event, delta: event.delta.slice(offset) } })
          } else listener({ seq, event })
        } catch {
          /* ignore */
        }
      }
    }
    if (liveRun.settled) return () => {}
    liveRun.subscribers.add(listener)
    return () => {
      liveRun.subscribers.delete(listener)
    }
  }

  private readonly lastToolReplayByRun = new WeakMap<LiveRun, Map<string, BufferedRunEvent>>()

  pushEvent(liveRun: LiveRun, event: RunEvent): void {
    const seq = liveRun.nextSeq++
    const liveEntry: BufferedRunEvent = { seq, event }
    let replayEntry = liveEntry
    const events = liveRun.events
    // Live clients receive only the new bytes. Replay keeps one replacement
    // per tool, including when multiple terminals interleave their updates.
    if (event.type === "tool_start" || event.type === "tool_update" || event.type === "tool_end") {
      let toolMap = this.lastToolReplayByRun.get(liveRun)
      if (!toolMap) {
        toolMap = new Map()
        this.lastToolReplayByRun.set(liveRun, toolMap)
      }
      if (event.type === "tool_update" || event.type === "tool_end") {
        const priorEntry = toolMap.get(event.callId)
        const prior = priorEntry?.event
        if (event.type === "tool_update" && event.append) {
          const base = prior?.type === "tool_update" || prior?.type === "tool_end" ? prior.output : ""
          replayEntry = {
            seq,
            event: { type: "tool_update", callId: event.callId, output: base + event.output },
          }
        }
        if (prior?.type === "tool_update" && priorEntry) {
          const idx =
            events[events.length - 1] === priorEntry ? events.length - 1 : events.lastIndexOf(priorEntry)
          if (idx >= 0) events.splice(idx, 1)
        }
      }
      const stored: BufferedRunEvent = { seq: replayEntry.seq, event: replayEntry.event }
      events.push(stored)
      toolMap.set(event.callId, stored)
      if (events.length > MAX_BUFFERED_EVENTS + 256) {
        events.splice(0, events.length - MAX_BUFFERED_EVENTS)
      }
    } else {
      const last = events[events.length - 1]
      if (
        last &&
        last.seq + 1 === seq &&
        (last.deltaOffsets?.length ?? 0) < 255 &&
        ((last.event.type === "text_delta" && event.type === "text_delta") ||
          (last.event.type === "thinking_delta" && event.type === "thinking_delta"))
      ) {
        ;(last.deltaOffsets ??= []).push(last.event.delta.length)
        last.seq = seq
        last.event.delta += event.delta
      } else {
        const bufferedEvent =
          event.type === "text_delta" || event.type === "thinking_delta" ? { ...event } : event
        events.push({ seq, event: bufferedEvent })
        if (events.length > MAX_BUFFERED_EVENTS + 256) {
          events.splice(0, events.length - MAX_BUFFERED_EVENTS)
        }
      }
    }

    if (event.type === "session_phase") {
      liveRun.startupPhase = event.phase
      liveRun.startupAgentName = event.phase ? event.agentName : null
      this.broadcastThreadStatus(liveRun.threadId)
    } else if (liveRun.startupPhase !== null && STARTUP_PHASE_CLEAR_EVENTS.has(event.type)) {
      liveRun.startupPhase = liveRun.startupAgentName = null
      this.broadcastThreadStatus(liveRun.threadId)
    }

    if (event.type === "tool_approval_required" || event.type === "ask_user")
      this.notifyWaitingForUser(liveRun.runId, true)
    else if (event.type === "tool_approval_resolved" || event.type === "ask_user_answered")
      this.notifyWaitingForUser(liveRun.runId, false)

    for (const sub of liveRun.subscribers) {
      try {
        sub(liveEntry)
      } catch {
        /* ignore */
      }
    }
  }
}
