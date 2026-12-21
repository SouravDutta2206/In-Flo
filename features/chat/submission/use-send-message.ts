import { isSkillReloadSlashCommand } from "@/shared/chat/slash-commands"
import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import { v4 as uuidv4 } from "uuid"
import { toast } from "sonner"
import { buildMessageRequest, isImmediateServerCommand } from "./build-message-request"
import { optimisticMessages, appendOptimistic, reconcileDispatch } from "./optimistic-message"
import type { DispatchResponse } from "@/shared/contracts/runs/queue"
import type { UploadedFileContext } from "@/shared/contracts/documents"
import type { CreateNewThread } from "@/features/threads/creation/use-create-thread"
import { BUILTIN_AGENT_ID } from "@/features/chat/chat-defaults"
import type { SendOptions } from "@/features/chat/chat-contract"
import { isActiveRunStatus } from "@/features/chat/streaming/run-status"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"

interface SendMessageOptions extends Pick<
  ChatState,
  | "navigationRef"
  | "threadRunsRef"
  | "currentThreadRef"
  | "activeSpaceRef"
  | "externalAgentsRef"
  | "selectedAgentIdRef"
  | "liveConfigOptions"
  | "activeRunIdRef"
  | "deepResearch"
  | "setAuthRequiredBanner"
  | "setCurrentThread"
  | "attachedStreamRef"
  | "setAttachedRunId"
  | "setAttachedThreadId"
  | "setQueuedSteers"
  | "isRunSteerableRef"
  | "setIsRunSteerable"
  | "sentFileIdsInRunRef"
  | "settings"
  | "selectedDocumentBanks"
  | "setDeepResearch"
  | "agentConfigOverrides"
  | "webSearch"
  | "enabledToolGroups"
  | "approvalPolicy"
> {
  refreshExternalAgents: (probePassive?: boolean) => Promise<void>
  discoverAgentCommands?: (
    agentId: string,
    opts?: { workspacePath?: string | null; force?: boolean }
  ) => Promise<unknown>
  detachCurrentStream: () => void
  consumeRunStream: (opts: {
    res: Response
    threadId: string
    isEphemeral: boolean
    initialAssistantId: string
    controller: AbortController
  }) => Promise<void>
  refreshCurrentThreadFromServer: () => Promise<void>
  createNewThread: CreateNewThread
}

export function useSendMessage({
  navigationRef,
  threadRunsRef,
  currentThreadRef,
  activeSpaceRef,
  externalAgentsRef,
  selectedAgentIdRef,
  liveConfigOptions,
  activeRunIdRef,
  deepResearch,
  setAuthRequiredBanner,
  setCurrentThread,
  attachedStreamRef,
  setAttachedRunId,
  setAttachedThreadId,
  setQueuedSteers,
  isRunSteerableRef,
  setIsRunSteerable,
  refreshExternalAgents,
  discoverAgentCommands,
  sentFileIdsInRunRef,
  detachCurrentStream,
  consumeRunStream,
  settings,
  selectedDocumentBanks,
  refreshCurrentThreadFromServer,
  setDeepResearch,
  createNewThread,
  agentConfigOverrides,
  webSearch,
  enabledToolGroups,
  approvalPolicy,
}: SendMessageOptions) {
  const sendMessage = useCallback(
    async (content: string, files?: UploadedFileContext[], opts?: SendOptions): Promise<boolean> => {
      const trimmed = content.trim()
      if (!trimmed) return false

      const agentId = selectedAgentIdRef.current
      const isBuiltin = agentId === BUILTIN_AGENT_ID

      if (isBuiltin && (!settings.activeModel || !settings.activeProvider)) {
        toast.error("Please select a model first.")
        return false
      }

      const navigation = navigationRef.current
      const curThread = currentThreadRef.current
      const draftId = curThread?.ephemeral ? curThread.id : opts?.draftId
      const activeRunIdNow = activeRunIdRef.current
      const curRunSummary = curThread ? threadRunsRef.current[curThread.id] : null
      const currentThreadBusy = Boolean(
        curThread &&
        ((curRunSummary && isActiveRunStatus(curRunSummary.status)) ||
          (attachedStreamRef.current?.threadId === curThread.id && activeRunIdNow))
      )

      // 1. Mid-turn steer (same steerable run — built-in or external ACP — normal message, not force-queued)
      const isSlash = /^\s*\/[^\s/]+(?:\s|$)/.test(trimmed)
      const activeRunningAgentIdNow = curRunSummary?.agentId || selectedAgentIdRef.current
      if (
        currentThreadBusy &&
        activeRunIdNow &&
        activeRunIdNow !== "starting" &&
        isRunSteerableRef.current &&
        !(activeSpaceRef.current === "chat" && deepResearch) &&
        !opts?.forceQueue &&
        !isSlash &&
        activeRunningAgentIdNow === agentId
      ) {
        const steerId = uuidv4()
        const optimisticCreatedAt = new Date().toISOString()
        const newlyAttachedFiles = (files || []).filter(
          (f) => f.id && (isBuiltin || !sentFileIdsInRunRef.current.has(f.id))
        )

        setQueuedSteers((prev) =>
          prev.some((q) => q.id === steerId)
            ? prev
            : [
                ...prev,
                { id: steerId, content: trimmed, createdAt: optimisticCreatedAt, files: newlyAttachedFiles },
              ]
        )

        // Reserve before POST so a recall racing the acknowledgement cannot be undone by it.
        const sent = sentFileIdsInRunRef.current
        if (!isBuiltin) for (const file of newlyAttachedFiles) sent.add(file.id)
        try {
          const steerRes = await fetch(`/api/runs/${activeRunIdNow}/steer`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              steerId,
              content: trimmed,
              files: newlyAttachedFiles,
              ...(draftId ? { draftId } : {}),
            }),
          })

          if (steerRes.ok) return true
          if (!isBuiltin) for (const file of newlyAttachedFiles) sent.delete(file.id)
          setQueuedSteers((prev) => prev.filter((q) => q.id !== steerId))
          if (steerRes.status !== 409 && steerRes.status !== 404) {
            const errData = await steerRes.json().catch(() => ({}))
            toast.error(errData.error || "Failed to steer this run")
            return false
          }
        } catch {
          if (!isBuiltin) for (const file of newlyAttachedFiles) sent.delete(file.id)
          setQueuedSteers((prev) => prev.filter((q) => q.id !== steerId))
          toast.error("Could not confirm delivery of this message")
          return false
        }
        if (navigation !== navigationRef.current) return false
      }

      // Temporary chats have no server queue. Keep the current stream attached
      // even during startup, before React has published the run ID.
      if (curThread?.ephemeral && attachedStreamRef.current?.threadId === curThread.id) {
        toast.error("Wait for the current response to finish or stop it before sending.")
        return false
      }

      const isCodeSpace = activeSpaceRef.current === "code"
      const useDeepResearch = !isCodeSpace && deepResearch
      if (useDeepResearch) {
        setDeepResearch(false)
      }

      let targetThread = currentThreadRef.current
      const isEphemeral = Boolean(targetThread?.ephemeral)
      if (!isEphemeral && (!targetThread || targetThread.space !== activeSpaceRef.current)) {
        targetThread = await createNewThread({
          space: activeSpaceRef.current,
          onThreadCreated: opts?.onThreadCreated,
        })
      }
      if (!targetThread) {
        toast.error("Failed to create conversation")
        return false
      }

      const extAgent = !isBuiltin
        ? externalAgentsRef.current.find((a) => a.id === agentId && a.enabled)
        : null
      if (!isBuiltin && !extAgent) {
        toast.error(
          "The selected ACP agent is disabled. Enable it in Settings → Providers or choose another model."
        )
        return false
      }
      const threadId = targetThread.id
      const submittedThread = targetThread
      const payload = buildMessageRequest({
        targetThread,
        agentId,
        extAgent,
        trimmed,
        files,
        draftId,
        useDeepResearch,
        agentConfigOverrides,
        liveConfigOptions,
        settings,
        enabledToolGroups,
        webSearch,
        selectedDocumentBanks,
        approvalPolicy,
      })

      const promoteAttachmentPreviews = (acceptedFiles?: UploadedFileContext[]) => {
        if (!isEphemeral && draftId && acceptedFiles?.length) {
          useRightPanelStore.getState().promoteAttachmentPreviews(
            threadId,
            acceptedFiles.map((file) => file.id)
          )
        }
      }

      async function handleDispatch(data: DispatchResponse, pair?: ReturnType<typeof optimisticMessages>) {
        setCurrentThread((prev) =>
          prev?.id === threadId ? reconcileDispatch(prev, data, submittedThread, pair) : prev
        )
        switch (data.status) {
          case "steered":
            if (
              currentThreadRef.current?.id === threadId &&
              (!activeRunIdRef.current ||
                activeRunIdRef.current === "starting" ||
                activeRunIdRef.current === data.runId)
            )
              setQueuedSteers((prev) =>
                prev.some((item) => item.id === data.steerId)
                  ? prev.map((item) => (item.id === data.steerId ? { ...item, files } : item))
                  : [...prev, { id: data.steerId, content: trimmed, createdAt: data.createdAt, files }]
              )
            break
          case "queued":
            toast.success("Message queued for after the current turn")
            break
          case "command_handled":
            toast.success(data.message || data.command + " completed")
            if (data.command === "/logout") void refreshExternalAgents(true)
            if (!isEphemeral) await refreshCurrentThreadFromServer()
            break
        }
      }

      // 2. If THIS thread is busy (switching agents, slash cmd, forceQueue, or runId still starting), dispatch to RunManager!
      //    If the active run settled just before our POST arrived, the server starts a live SSE stream;
      //    consume THAT stream directly instead of falling through and double-dispatching the message.
      if (currentThreadBusy && !isEphemeral && targetThread.id === curThread?.id) {
        const raceController = new AbortController()
        const res = await fetch(`/api/threads/${targetThread.id}/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...payload, forceQueue: Boolean(opts?.forceQueue) }),
          signal: raceController.signal,
        }).catch(() => null)
        if (!res) {
          toast.error("Could not confirm whether the message was queued")
          return false
        }
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}))
          toast.error(errData.error || `Failed to queue message (${res.status})`)
          return false
        }
        const ct = res.headers.get("content-type") || ""
        if (ct.includes("application/json")) {
          const data = (await res.json()) as DispatchResponse
          if (data.status === "queued") promoteAttachmentPreviews(data.queuedTurn.files)
          if (navigation === navigationRef.current) await handleDispatch(data)
          return true
        }
        promoteAttachmentPreviews(files)
        if (navigation !== navigationRef.current) {
          raceController.abort()
          return true
        }
        // Prior run finished right as we posted — attach directly to the newly started SSE stream
        detachCurrentStream()
        const headerRunId = res.headers.get("x-inflo-run-id")
        attachedStreamRef.current = {
          threadId: targetThread.id,
          runId: headerRunId,
          controller: raceController,
        }
        setAttachedThreadId(targetThread.id)
        setAttachedRunId(headerRunId || "starting")
        await refreshCurrentThreadFromServer()
        await consumeRunStream({
          res,
          threadId: targetThread.id,
          isEphemeral: false,
          initialAssistantId: "",
          controller: raceController,
        })
        return true
      }

      // 3. Start fresh turn on idle thread (NEVER cancels background runs on OTHER threads!)
      const immediate = isImmediateServerCommand(trimmed, agentId, files?.length ?? 0)
      const shouldRefreshSkillsAfterTurn =
        agentId !== BUILTIN_AGENT_ID && isSkillReloadSlashCommand(trimmed, files?.length ?? 0)

      const tempAssistantId = uuidv4()
      const pair = immediate
        ? undefined
        : optimisticMessages(
            threadId,
            agentId,
            trimmed,
            tempAssistantId,
            payload.provider,
            payload.model || extAgent?.name,
            files
          )
      const optimisticAttachmentIds = new Set<string>()
      if (pair) {
        setCurrentThread((prev) => {
          if (prev?.id !== threadId) return prev
          const next = appendOptimistic(prev, pair, files)
          for (const file of next.activeAttachments?.slice(prev.activeAttachments?.length ?? 0) ?? []) {
            optimisticAttachmentIds.add(file.id)
          }
          return next
        })
      }

      detachCurrentStream()
      const controller = new AbortController()
      attachedStreamRef.current = { threadId: targetThread.id, runId: null, controller }
      setAttachedThreadId(targetThread.id)
      setAttachedRunId("starting")
      isRunSteerableRef.current = !useDeepResearch
      setIsRunSteerable(!useDeepResearch)
      sentFileIdsInRunRef.current = new Set((files || []).map((f) => f.id).filter(Boolean))
      setQueuedSteers([])
      setAuthRequiredBanner(null)

      let dispatched = false
      try {
        const endpoint = isEphemeral ? "/api/threads/ephemeral/runs" : `/api/threads/${targetThread.id}/runs`
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...payload, forceQueue: Boolean(opts?.forceQueue) }),
          signal: controller.signal,
        })

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}))
          throw new Error(errData.error || `Request failed (${res.status})`)
        }
        dispatched = true

        const contentType = res.headers.get("content-type") || ""
        if (contentType.includes("application/json")) {
          const data = (await res.json()) as DispatchResponse
          if (data.status === "queued") promoteAttachmentPreviews(data.queuedTurn.files)
          if (attachedStreamRef.current?.controller !== controller) return true
          detachCurrentStream()
          await handleDispatch(data, pair)
          return true
        }

        promoteAttachmentPreviews(files)
        const headerRunId = res.headers.get("x-inflo-run-id")
        if (headerRunId && attachedStreamRef.current?.controller === controller) {
          attachedStreamRef.current.runId = headerRunId
          setAttachedRunId(headerRunId)
        }

        await consumeRunStream({
          res,
          threadId: targetThread.id,
          isEphemeral,
          initialAssistantId: tempAssistantId,
          controller,
        })
        if (shouldRefreshSkillsAfterTurn) {
          void discoverAgentCommands?.(agentId, { workspacePath: targetThread.workspacePath, force: true })
        }
        return true
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          return true
        } else {
          const msg = err instanceof Error ? err.message : "Failed to run agent"
          toast.error(msg)
          setCurrentThread((prev) => {
            if (!prev || prev.id !== threadId) return prev
            return {
              ...prev,
              activeAttachments:
                !dispatched && optimisticAttachmentIds.size
                  ? prev.activeAttachments?.filter((file) => !optimisticAttachmentIds.has(file.id))
                  : prev.activeAttachments,
              messages: (prev.messages || []).map((m) =>
                m.id === tempAssistantId
                  ? {
                      ...m,
                      content: m.content || `Error: ${msg}`,
                      parts: m.parts.length > 0 ? m.parts : [{ type: "text", text: `**Error:** ${msg}` }],
                    }
                  : m
              ),
            }
          })
          if (attachedStreamRef.current?.controller === controller) detachCurrentStream()
          return !pair
        }
      }
    },
    [
      navigationRef,
      activeRunIdRef,
      activeSpaceRef,
      agentConfigOverrides,
      approvalPolicy,
      attachedStreamRef,
      consumeRunStream,
      createNewThread,
      currentThreadRef,
      deepResearch,
      detachCurrentStream,
      discoverAgentCommands,
      enabledToolGroups,
      externalAgentsRef,
      isRunSteerableRef,
      liveConfigOptions,
      refreshCurrentThreadFromServer,
      refreshExternalAgents,
      selectedAgentIdRef,
      selectedDocumentBanks,
      sentFileIdsInRunRef,
      setAttachedRunId,
      setAttachedThreadId,
      setAuthRequiredBanner,
      setCurrentThread,
      setDeepResearch,
      setIsRunSteerable,
      setQueuedSteers,
      settings,
      threadRunsRef,
      webSearch,
    ]
  )
  return { sendMessage }
}
