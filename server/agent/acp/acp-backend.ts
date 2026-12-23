import { v4 as uuidv4 } from "uuid"
import { isAcpMaintenanceCommand, resolveAcpWirePrompt } from "@/shared/chat/slash-commands"
import { isImageAttachment } from "@/shared/documents/chat-attachment-policy"
import {
  addMessage,
  buildAttachmentMessageParts,
  chatDocumentMetaToAttachment,
  deleteMessageById,
  getAgentSession,
  getExternalAgent,
  getOrCreateAgentSession,
  promoteChatAttachments,
  updateAgentSession,
} from "@/server/db"
import {
  injectAcpDocumentDelivery,
  prepareAcpPromptDocuments,
  snapshotAcpAttachmentSessionState,
} from "@/server/agent/acp/attachments/acp-document-delivery"
import { buildAcpImagePromptParts } from "@/server/agent/acp/attachments/build-prompt"
import { CitationRegistry } from "@/server/agent/turns/citation-registry"
import { registerRun, unregisterRun } from "@/server/agent/runs/run-state"
import { registerRunSteerHandlers } from "@/server/agent/interactions/run-interactions"
import { registerPdfSources } from "@/server/rag/documents"
import { isAcpAuthRequiredError } from "@/server/agent/acp/connection/acp-connection"
import {
  applySessionConfigOption,
  resolveActiveAcpModelSupportsImage,
} from "@/server/agent/acp/configuration/config-options"
import {
  buildInfloAcpMcpServers,
  registerAcpMcpTurnSink,
  unregisterAcpMcpTurnSink,
} from "@/server/agent/acp/mcp/inflo-mcp-bridge"
import { mapApprovalPolicyToAcpMode } from "@/shared/agents/acp-mode-mapping"
import { expandComposerCitations } from "@/shared/chat/composer-citation"
import { raceWithChildError } from "@/server/agent/acp/processes/process-utils"
import {
  attachNativeAcpSession,
  openOrReusePooledSession,
} from "@/server/agent/acp/sessions/session-lifecycle"
import {
  getAcpSessionPool,
  isPooledSessionAlive,
  type PooledAcpSession,
} from "@/server/agent/acp/sessions/session-pool"
import {
  createAcpSessionUpdateHandler,
  isSettledToolStatus,
} from "@/server/agent/acp/connection/update-mapper"
import { getAgentAuthService } from "@/server/agent/auth/auth-service"
import {
  buildAcpAgentInstructions,
  getAcpHarnessLabel,
  wrapAcpPromptWithInstructions,
} from "@/server/agent/builtin/instructions"
import { TurnMessageAccumulator } from "@/server/agent/turns/turn-accumulator"
import type { AgentBackend, TurnExecutionResult, TurnStartInput } from "@/server/agent/backend"
import type { AgentCapabilities, ExternalAgentConfig } from "@/shared/contracts/agents/configuration"
import type { AgentMessage, MessagePart } from "@/shared/contracts/chat/messages"
import type { UploadedFileContext } from "@/shared/contracts/documents"
import type { AgentStartupPhase } from "@/shared/contracts/runs/status"

const CANCEL_ESCALATE_MS = 10_000
const DEFAULT_ACP_CAPABILITIES: AgentCapabilities = {
  supportsImagePrompts: false,
  supportsPersistentSession: true,
  supportsNativeResume: false,
  supportsSessionLoad: false,
  supportsMidTurnSteer: true,
  supportsModelSwitchInSession: true,
  supportsModeSwitchInSession: true,
  supportsNativeHistoryInjection: false,
  supportsNativeRollback: false,
  supportedPermissionModes: [],
}

interface QueuedAcpSteer {
  draftId?: string | null
  id: string
  displayContent: string
  promptContent: string
  files: UploadedFileContext[]
  createdAt: string
}

export class AcpBackend implements AgentBackend {
  readonly id: string
  readonly kind = "acp" as const
  private activeCancels = new Map<string, () => Promise<void>>()

  constructor(agentId: string) {
    this.id = agentId
  }

  private getAgentConfig(): ExternalAgentConfig {
    const agent = getExternalAgent(this.id)
    if (!agent) throw new Error(`External ACP agent "${this.id}" not found.`)
    return agent
  }

  async getCapabilities(): Promise<AgentCapabilities> {
    const agent = getExternalAgent(this.id)
    return agent?.capabilities
      ? { ...agent.capabilities, supportsMidTurnSteer: true }
      : DEFAULT_ACP_CAPABILITIES
  }

  async startTurn(input: TurnStartInput): Promise<TurnExecutionResult> {
    const agent = this.getAgentConfig()
    const workspacePath = input.workspacePath
    if (!workspacePath) {
      const msg = `${agent.name} requires an active Code workspace folder.`
      input.emit({ type: "run_error", error: msg })
      return { status: "failed", errorMessage: msg, refusedBeforePrompt: true }
    }

    const resolvedModelName = input.modelId || agent.defaultModel || agent.name
    const assistantMsgId = input.assistantMessageId || uuidv4()
    const pool = getAcpSessionPool()
    const dbSession = getOrCreateAgentSession({
      threadId: input.threadId,
      agentId: this.id,
      driverKind: "acp",
      workspacePath,
    })

    const runAbort = new AbortController()
    registerRun(input.runId, input.threadId, runAbort)

    const queuedSteers: QueuedAcpSteer[] = []
    let acceptingSteers = true
    let steerCancelPending = false
    let anySegmentProducedOutput = false
    let turnState: "before_prompt" | "prompt_sent" | "output_started" | "settled" = "before_prompt"
    let cancelRequested = input.signal.aborted
    let pooled: PooledAcpSession | null = null
    let fallbackHandoffId: string | null = null
    const toolStartTimes = new Map<string, number>()
    let contextUsage: { usedTokens?: number; maxTokens?: number } | undefined

    const acc = new TurnMessageAccumulator({
      threadId: input.threadId,
      runId: input.runId,
      agentId: this.id,
      modelId: resolvedModelName,
      provider: "acp",
      runOrdinal: input.runOrdinal,
      initialMessageId: assistantMsgId,
      initialParts: input.handoffDivider ? [{ type: "handoff_divider", ...input.handoffDivider }] : undefined,
      onAssistantMessageCreated: ({ id }) =>
        input.emit({
          type: "assistant_turn_started",
          messageId: id,
          model: resolvedModelName,
          provider: "acp",
        }),
      onThinkingDone: (durationMs) => input.emit({ type: "thinking_done", durationMs }),
      onToolSettled: (part) =>
        input.emit({
          type: "tool_end",
          callId: part.callId,
          status: part.status === "done" ? "done" : "error",
          output: part.output || "",
          durationMs: part.durationMs ?? 0,
        }),
    })

    const isPromptInFlight = () =>
      (turnState === "prompt_sent" || turnState === "output_started") &&
      Boolean(pooled && !pooled.closed && pooled.nativeSessionId)

    const attachmentCount = input.builtinOptions?.attachedFiles.length ?? 0
    const steerable = !isAcpMaintenanceCommand(input.userContent, attachmentCount)
    if (steerable) {
      registerRunSteerHandlers(input.runId, {
        steer: async (steerInput) => {
          if (!acceptingSteers || cancelRequested || runAbort.signal.aborted) {
            throw new Error("Run is no longer accepting steer messages")
          }
          const displayContent = steerInput.content.trim()
          const steerFiles = Array.isArray(steerInput.files) ? steerInput.files : []
          const promptContent = expandComposerCitations(displayContent)
          const steerId = steerInput.steerId?.trim() || uuidv4()
          const createdAt = new Date().toISOString()
          queuedSteers.push({
            id: steerId,
            displayContent,
            promptContent,
            files: steerFiles,
            draftId: steerInput.draftId,
            createdAt,
          })
          input.emit({ type: "steer_queued", steerId, content: displayContent, createdAt })

          if (isPromptInFlight() && !steerCancelPending) {
            steerCancelPending = true
            pooled!.callbacks.cancelPendingApprovalsForSteer()
            void pooled!.connection.agent
              .notify("session/cancel", { sessionId: pooled!.nativeSessionId })
              .catch(() => {})
          }
          return { steerId, createdAt }
        },
        removeSteer: (steerId) => {
          const idx = queuedSteers.findIndex((item) => item.id === steerId)
          if (idx === -1) return false
          queuedSteers.splice(idx, 1)
          input.emit({ type: "steer_removed", steerId })
          return true
        },
        clearSteers: () => {
          acceptingSteers = false
          queuedSteers.length = 0
        },
        getPendingFileIds: () => queuedSteers.flatMap((item) => item.files.map((f) => f.id)),
      })
    }

    const citations = new CitationRegistry()
    const persistSegment = (extra?: Partial<AgentMessage>): AgentMessage => {
      const fields = citations.hasAny() ? { ...extra, sources: citations.getAll() } : extra
      return acc.persist(fields) ?? acc.buildAgentMessage(fields)
    }

    let cancelNotifyPromise: Promise<void> | null = null
    this.activeCancels.set(input.runId, async () => {
      cancelRequested = true
      if (!cancelNotifyPromise && isPromptInFlight()) {
        cancelNotifyPromise = pooled!.connection.agent
          .notify("session/cancel", { sessionId: pooled!.nativeSessionId })
          .catch(() => {})
      }
      if (cancelNotifyPromise) await cancelNotifyPromise
    })

    const onAbort = () => {
      cancelRequested = true
      acceptingSteers = false
      runAbort.abort()
      void this.activeCancels.get(input.runId)?.()
    }
    input.signal.addEventListener("abort", onAbort, { once: true })

    const deliverSteersAndRotateSegment = (
      drained: QueuedAcpSteer[],
      opts: { isBeforeFirstPrompt: boolean; wasInterruptedForSteer: boolean }
    ) => {
      if (!opts.isBeforeFirstPrompt) acc.finalizeOpenWork(opts.wasInterruptedForSteer ? "error" : "done")
      let previousAssistantMessage: AgentMessage | undefined
      let discardEmptyAssistantId: string | undefined
      const currentMsgId = acc.messageId ?? assistantMsgId
      if (acc.hasVisibleOutput) previousAssistantMessage = persistSegment()
      else {
        deleteMessageById(currentMsgId)
        discardEmptyAssistantId = currentMsgId
      }

      drained.forEach((steerItem, i) => {
        if (steerItem.files.length > 0) {
          const promoted = promoteChatAttachments({
            threadId: input.threadId,
            draftId: steerItem.draftId,
            fileIds: steerItem.files.map((f) => f.id),
          })
          steerItem.files = promoted.map(chatDocumentMetaToAttachment)
        }
        steerItem.promptContent =
          registerPdfSources(steerItem.displayContent, citations) + steerItem.promptContent
        const persistedUserMsg = addMessage(input.threadId, {
          id: steerItem.id,
          role: "user",
          content: steerItem.displayContent,
          parts: [
            { type: "text", text: steerItem.displayContent },
            ...buildAttachmentMessageParts(steerItem.files),
          ],
          runId: input.runId,
          agentId: this.id,
          createdAt: new Date().toISOString(),
        })
        input.emit({
          type: "steer_delivered",
          steerId: steerItem.id,
          message: persistedUserMsg,
          previousAssistantMessage: i === 0 ? previousAssistantMessage : undefined,
          discardEmptyAssistantId: i === 0 ? discardEmptyAssistantId : undefined,
        })
      })
      anySegmentProducedOutput ||= acc.hasAssistantOutput
      acc.resetSegment()
      toolStartTimes.clear()
      acc.ensureAssistantMessage()
    }

    let activeStartupPhase: AgentStartupPhase | null = null
    const reportStartupPhase = (phase: AgentStartupPhase | null) => {
      if (activeStartupPhase === phase) return
      activeStartupPhase = phase
      input.emit({ type: "session_phase", phase, agentId: this.id, agentName: agent.name })
    }

    try {
      input.emit({
        type: "run_started",
        runId: input.runId,
        messageId: assistantMsgId,
        model: resolvedModelName,
        provider: "acp",
        agentId: this.id,
        runOrdinal: input.runOrdinal,
        steerable,
      })

      const opened = await openOrReusePooledSession({
        threadId: input.threadId,
        agentId: this.id,
        workspacePath,
        agent,
        onColdLaunch: () => reportStartupPhase("launch"),
      })
      pooled = opened.pooled
      pool.pinActiveTurn(pooled, true)
      pooled.callbacks.setActiveTurn({
        threadId: input.threadId,
        runId: input.runId,
        approvalPolicy: input.approvalPolicy,
        signal: input.signal,
        emit: (event) => {
          if (event.type === "tool_approval_required") {
            acc.finalizeThinking()
            if (!toolStartTimes.has(event.callId)) toolStartTimes.set(event.callId, Date.now())
            const prev = acc.getToolPart(event.callId)
            acc.upsertToolPart({
              type: "tool_call",
              callId: event.callId,
              name: prev?.name || event.name,
              args: Object.keys(event.args).length > 0 ? event.args : prev?.args || {},
              status: "awaiting_approval",
              approvalId: event.approvalId,
              diff: event.diff ?? prev?.diff,
              summary: event.summary ?? prev?.summary,
              output: prev?.output,
            })
          } else if (event.type === "tool_approval_resolved") {
            const base: Extract<MessagePart, { type: "tool_call" }> = acc.getToolPart(event.callId) || {
              type: "tool_call",
              callId: event.callId,
              name: "tool",
              args: {},
              status: "running",
            }
            if (event.decision === "deny") {
              const started = toolStartTimes.get(event.callId)
              acc.upsertToolPart({
                ...base,
                status: "denied",
                approvalId: undefined,
                output: base.output || "Action denied by user.",
                durationMs:
                  base.durationMs ?? (started !== undefined ? Math.max(0, Date.now() - started) : 0),
              })
            } else {
              acc.upsertToolPart({
                ...base,
                status: isSettledToolStatus(base.status) ? base.status : "running",
                approvalId: undefined,
              })
            }
          }
          input.emit(event)
        },
        onWaitingForUser: input.onWaitingForUser,
      })

      if (cancelRequested) return { status: "cancelled", refusedBeforePrompt: true }

      await registerAcpMcpTurnSink(input.threadId, this.id, {
        onHtmlRender: (payload) => {
          acc.finalizeThinking()
          acc.appendPart({ type: "html_render", ...payload })
          input.emit({ type: "html_render", ...payload })
        },
      })
      const mcpServers = await buildInfloAcpMcpServers(input.threadId, this.id)

      const { discoveredOptions, openedNewAfterFailedResume } = await attachNativeAcpSession({
        pooled,
        dbSession,
        agent,
        workspacePath,
        mcpServers,
        spawnedNew: opened.spawnedNew,
        reportStartupPhase,
      })
      if (discoveredOptions.length > 0) {
        input.emit({ type: "config_options_updated", configOptions: discoveredOptions })
      }

      let promptTextToSend = input.promptText
      let effectiveInlineContextLength = input.inlineContextLength ?? 0
      if (openedNewAfterFailedResume && input.buildResumeFallbackPrompt && pooled.nativeSessionId) {
        const fallback = await input.buildResumeFallbackPrompt(pooled.nativeSessionId)
        if (fallback) {
          promptTextToSend = fallback.promptText
          effectiveInlineContextLength = fallback.inlineContextLength
          fallbackHandoffId = fallback.handoffId
          acc.appendPart({ type: "handoff_divider", ...fallback.divider })
          input.emit({ type: "handoff_applied", ...fallback.divider })
        }
      }

      pooled.onSessionUpdate = createAcpSessionUpdateHandler({
        pooled,
        dbSessionId: dbSession.id,
        agentId: agent.id,
        authDriver: agent.authDriver,
        accumulator: acc,
        toolStartTimes,
        emit: input.emit,
        onStreamingStarted: () => {
          if (turnState === "prompt_sent") {
            turnState = "output_started"
            anySegmentProducedOutput = true
          }
        },
        onContextUsage: (usage) => {
          contextUsage = usage
        },
      })

      // Apply mode/model/config overrides (no-op when live session already matches)
      const overrides: Record<string, string> = { ...(input.configOverrides || {}) }
      const modeOpt = pooled.configOptions.find((o) => o.category === "mode" || o.id === "mode")
      if (modeOpt) {
        delete overrides[modeOpt.id]
        const mappedMode = mapApprovalPolicyToAcpMode(input.approvalPolicy, modeOpt)
        if (mappedMode && modeOpt.currentValue !== mappedMode) overrides[modeOpt.id] = mappedMode
      }
      if (input.modelId && input.modelId !== "default") {
        const modelOpt = pooled.configOptions.find((o) => o.category === "model" || o.id === "model")
        const modelKey = modelOpt?.id || "model"
        if (!overrides[modelKey] && modelOpt && modelOpt.currentValue !== input.modelId) {
          overrides[modelKey] = input.modelId
        }
      }

      let configChanged = false
      for (const [configId, value] of Object.entries(overrides)) {
        if (await applySessionConfigOption(pooled, configId, value, agent.authDriver)) configChanged = true
      }
      if (configChanged && pooled.configOptions.length > 0) {
        updateAgentSession(dbSession.id, { configOptions: pooled.configOptions })
        input.emit({ type: "config_options_updated", configOptions: pooled.configOptions })
      }

      if (cancelRequested) return { status: "cancelled", refusedBeforePrompt: true, fallbackHandoffId }

      reportStartupPhase(null)
      await input.onPromptAccepted?.(pooled.nativeSessionId, fallbackHandoffId)

      if (!effectiveInlineContextLength) {
        const commands = pooled.availableCommands.length
          ? pooled.availableCommands
          : (agent.advertisedSlashCommands ?? [])
        promptTextToSend = resolveAcpWirePrompt(promptTextToSend, commands)
      }

      const supportsImagePrompts = Boolean(pooled.capabilities.supportsImagePrompts)
      const fallbackModelId =
        input.modelId === "default" ? (agent.defaultModel ?? undefined) : resolvedModelName
      const initialImages = (input.builtinOptions?.attachedFiles ?? []).filter(isImageAttachment)
      const hasQueuedSteerImages = () => queuedSteers.some((steer) => steer.files.some(isImageAttachment))
      const modelSupportsImages =
        supportsImagePrompts && (initialImages.length > 0 || hasQueuedSteerImages())
          ? await resolveActiveAcpModelSupportsImage(agent, pooled, fallbackModelId)
          : undefined
      if (cancelRequested) return { status: "cancelled", refusedBeforePrompt: true, fallbackHandoffId }

      const hasEarlySteers = queuedSteers.length > 0
      if (hasEarlySteers) {
        const earlyDrained = queuedSteers.splice(0, queuedSteers.length)
        deliverSteersAndRotateSegment(earlyDrained, {
          isBeforeFirstPrompt: true,
          wasInterruptedForSteer: false,
        })
        initialImages.push(...earlyDrained.flatMap((s) => s.files.filter(isImageAttachment)))
        promptTextToSend = `${promptTextToSend}\n\n[User follow-up]:\n${earlyDrained.map((s) => s.promptContent).join("\n\n")}`
      }

      const imageParts = buildAcpImagePromptParts({
        images: initialImages,
        supportsImagePrompts,
        modelSupportsImages,
      })
      let nextImageBlocks = imageParts.imageBlocks
      const initial = prepareAcpPromptDocuments(
        pooled,
        input.threadId,
        promptTextToSend,
        effectiveInlineContextLength,
        hasEarlySteers
      )
      let delivery = initial.delivery
      // Document delivery can move the handoff's user-message boundary.
      if (effectiveInlineContextLength)
        effectiveInlineContextLength += initial.prompt.length - promptTextToSend.length
      promptTextToSend = initial.prompt
      if (imageParts.imageContextText) {
        promptTextToSend = injectAcpDocumentDelivery(
          promptTextToSend,
          imageParts.imageContextText,
          effectiveInlineContextLength
        )
      }
      if (delivery) promptTextToSend = registerPdfSources(input.userContent, citations) + promptTextToSend
      if (!pooled.nativeInstructionsDelivered) {
        const wrapped = wrapAcpPromptWithInstructions({
          prompt: promptTextToSend,
          instructions: buildAcpAgentInstructions({
            harness: getAcpHarnessLabel(agent.authDriver, agent.name),
            workspacePath,
            model: resolvedModelName,
            approvalPolicy: input.approvalPolicy,
          }),
          previousInstructions: pooled.lastDeliveredInstructions,
        })
        promptTextToSend = wrapped.text
        if (wrapped.delivered !== null) pooled.lastDeliveredInstructions = wrapped.delivered
      }

      let nextPromptText: string | null = promptTextToSend
      let lastPromptRes: { stopReason?: string; escalated?: boolean } = {}
      while (nextPromptText !== null && !cancelRequested) {
        let steerCancelRejectedBeforeStart = false
        steerCancelPending = false
        turnState = "prompt_sent"
        const promptPromise = raceWithChildError(
          pooled.process.child,
          pooled.connection.agent.request("session/prompt", {
            sessionId: pooled.nativeSessionId!,
            prompt: [{ type: "text", text: nextPromptText }, ...nextImageBlocks],
          }),
          agent.name
        )

        let cancelTimeout: ReturnType<typeof setTimeout> | null = null
        let onAbortForEscalate: (() => void) | null = null
        const cancelEscalatePromise = new Promise<{ stopReason: "cancelled"; escalated: true }>((resolve) => {
          const startTimer = () => {
            if (!cancelTimeout)
              cancelTimeout = setTimeout(
                () => resolve({ stopReason: "cancelled", escalated: true }),
                CANCEL_ESCALATE_MS
              )
          }
          onAbortForEscalate = startTimer
          if (cancelRequested) startTimer()
          input.signal.addEventListener("abort", startTimer, { once: true })
        })

        try {
          lastPromptRes = (await Promise.race([promptPromise, cancelEscalatePromise])) as {
            stopReason?: string
            escalated?: boolean
          }
        } catch (promptErr) {
          const errRec = promptErr as { code?: number; message?: string } | null
          const errMsg = String(errRec?.message || promptErr || "").toLowerCase()
          const isCancelErr = errRec?.code === -32800 || errMsg.includes("cancel") || errMsg.includes("abort")
          if (steerCancelPending && !cancelRequested && isCancelErr && isPooledSessionAlive(pooled)) {
            steerCancelRejectedBeforeStart = turnState === "prompt_sent"
            lastPromptRes = { stopReason: "cancelled" }
          } else {
            throw promptErr
          }
        } finally {
          if (cancelTimeout) clearTimeout(cancelTimeout)
          if (onAbortForEscalate) input.signal.removeEventListener("abort", onAbortForEscalate)
        }

        if (lastPromptRes?.escalated) {
          turnState = "settled"
          acceptingSteers = false
          acc.finalizeOpenWork("error")
          await pool.closeSession(input.threadId, this.id, pooled)
          updateAgentSession(dbSession.id, { status: "broken" })
          const partialMsg = persistSegment()
          input.emit({ type: "run_interrupted", message: partialMsg })
          return {
            status: "interrupted",
            assistantMessage: partialMsg,
            nativeSessionId: null,
            contextUsage,
          }
        }
        // Record delivered attachments only when the prompt was accepted/processed by the ACP session.
        if (
          delivery &&
          !steerCancelRejectedBeforeStart &&
          !(cancelRequested && turnState === "prompt_sent")
        ) {
          delivery.commitDelivery()
          if (delivery.toDeliverIds.length || delivery.newlyReleasedIds.length) {
            updateAgentSession(dbSession.id, {
              deliveredAttachments: snapshotAcpAttachmentSessionState(pooled),
            })
          }
        }
        if (cancelRequested) break

        if (queuedSteers.length > 0) {
          // The previous request has finished. Include steers arriving during model lookup in this drain.
          turnState = "settled"
          const steerModelSupportsImages =
            supportsImagePrompts && hasQueuedSteerImages()
              ? await resolveActiveAcpModelSupportsImage(agent, pooled, fallbackModelId)
              : undefined
          if (cancelRequested || !queuedSteers.length) break
          const drained = queuedSteers.splice(0, queuedSteers.length)
          deliverSteersAndRotateSegment(drained, {
            isBeforeFirstPrompt: false,
            wasInterruptedForSteer: steerCancelPending,
          })
          const followUp = prepareAcpPromptDocuments(
            pooled,
            input.threadId,
            drained.map((s) => s.promptContent).join("\n\n"),
            0,
            true
          )
          const steerImages = drained.flatMap((s) => s.files.filter(isImageAttachment))
          const steerImageParts = buildAcpImagePromptParts({
            images: steerImages,
            supportsImagePrompts,
            modelSupportsImages: steerModelSupportsImages,
          })
          nextPromptText = steerImageParts.imageContextText
            ? injectAcpDocumentDelivery(followUp.prompt, steerImageParts.imageContextText)
            : followUp.prompt
          nextImageBlocks = steerImageParts.imageBlocks
          delivery = followUp.delivery
        } else {
          nextPromptText = null
        }
      }

      acceptingSteers = false
      turnState = "settled"
      const isCancelled =
        cancelRequested || (lastPromptRes?.stopReason === "cancelled" && !steerCancelPending)
      acc.finalizeOpenWork(isCancelled ? "error" : "done")
      const finalMsg = persistSegment()
      input.emit({ type: "run_complete", message: finalMsg })
      return {
        status: isCancelled ? "cancelled" : "completed",
        assistantMessage: finalMsg,
        nativeSessionId: pooled.nativeSessionId,
        contextUsage,
        fallbackHandoffId,
      }
    } catch (err) {
      acceptingSteers = false
      acc.finalizeOpenWork("error")
      anySegmentProducedOutput ||= acc.hasAssistantOutput
      const refusedBeforePrompt = !anySegmentProducedOutput && turnState === "before_prompt"
      const promptDropped = !anySegmentProducedOutput && turnState === "prompt_sent"
      const keepParts = acc.parts.length > 0 && (cancelRequested || !(refusedBeforePrompt || promptDropped))
      const rawMessage = err instanceof Error ? err.message : String(err)
      if (isAcpAuthRequiredError(err)) {
        const authMsg = `${agent.name} requires sign-in. Open Settings → Providers to authenticate.`
        if (pooled) await pool.closeSession(input.threadId, this.id, pooled)
        await getAgentAuthService().markUnauthenticated(this.id, "Sign-in required")
        persistSegment({
          content: acc.content || authMsg,
          parts: keepParts ? acc.parts : [{ type: "text", text: authMsg }],
        })
        input.emit({ type: "auth_required", agentId: this.id, message: authMsg })
        input.emit({ type: "run_error", error: authMsg })
        return {
          status: "failed",
          errorMessage: authMsg,
          refusedBeforePrompt,
          promptDropped,
          authRequired: true,
        }
      }
      if (pooled && !isPooledSessionAlive(pooled)) {
        updateAgentSession(dbSession.id, { status: "broken" })
        await pool.closeSession(input.threadId, this.id, pooled)
      }
      const stderrTail = pooled?.process.getStderrTail()
      const cleanErr =
        stderrTail && !rawMessage.includes(stderrTail)
          ? `${rawMessage}\n\nAgent stderr:\n${stderrTail}`
          : rawMessage
      persistSegment({
        content: acc.content || `Error: ${cleanErr}`,
        parts: keepParts ? acc.parts : [{ type: "text", text: `Error: ${cleanErr}` }],
      })
      input.emit({ type: "run_error", error: cleanErr })
      return {
        status: cancelRequested ? "cancelled" : "failed",
        errorMessage: cleanErr,
        refusedBeforePrompt,
        promptDropped,
        fallbackHandoffId,
      }
    } finally {
      acceptingSteers = false
      reportStartupPhase(null)
      input.signal.removeEventListener("abort", onAbort)
      this.activeCancels.delete(input.runId)
      unregisterRun(input.runId)
      unregisterAcpMcpTurnSink(input.threadId, this.id)
      if (pooled) {
        pooled.onSessionUpdate = null
        pooled.callbacks.setActiveTurn(null)
        pool.pinActiveTurn(pooled, false)
      }
    }
  }

  async cancelTurn(runId: string): Promise<void> {
    await this.activeCancels.get(runId)?.()
  }

  async rollbackSession(threadId: string, _targetRunOrdinal: number): Promise<boolean> {
    await this.closeSession(threadId)
    const dbSession = getAgentSession(threadId, this.id)
    if (dbSession) {
      updateAgentSession(dbSession.id, {
        nativeSessionId: null,
        deliveredAttachments: null,
        status: "idle",
        lastSyncedMessageId: null,
        lastSyncedRunOrdinal: 0,
      })
    }
    return false
  }

  async closeSession(threadId: string): Promise<void> {
    await getAcpSessionPool().closeSession(threadId, this.id)
  }
}

const globalForAcpBackends = globalThis as unknown as { __infloAcpBackends?: Map<string, AcpBackend> }

export function getAcpBackend(agentId: string): AcpBackend {
  const map = (globalForAcpBackends.__infloAcpBackends ??= new Map())
  let backend = map.get(agentId)
  if (!backend) {
    backend = new AcpBackend(agentId)
    map.set(agentId, backend)
  }
  return backend
}
