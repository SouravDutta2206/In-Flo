"use client"

import { memo, useCallback, useEffect, useRef, useState } from "react"
import { CheckCircle2, Copy, ExternalLink, KeyRound, Loader2, LogOut, ShieldAlert, X } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { AgentAuthTerminal } from "@/features/agents/authentication/agent-auth-terminal"
import type { AgentAuthState, AgentAuthStatus } from "@/shared/contracts/agents/authentication"
import type { ExternalAgentConfig } from "@/shared/contracts/agents/configuration"

interface AgentAuthenticationSectionProps {
  agent: ExternalAgentConfig
  onAuthChanged: (succeeded?: boolean) => void
  hasSharedApiKey?: boolean
  sharedApiKeyHint?: string | null
  visible?: boolean
}

function redactEmail(email: string): string {
  const [local, domain] = email.split("@")
  if (!domain) return "••••••"
  const prefix = local.slice(0, Math.min(2, local.length))
  return `${prefix}•••@${domain}`
}

function isPhaseActive(phase?: AgentAuthState["phase"] | null): boolean {
  return phase === "starting" || phase === "waiting" || phase === "verifying"
}

export const AgentAuthenticationSection = memo(function AgentAuthenticationSection({
  agent,
  onAuthChanged,
  hasSharedApiKey = false,
  sharedApiKeyHint = null,
  visible = true,
}: AgentAuthenticationSectionProps) {
  const [authState, setAuthState] = useState<AgentAuthState | null>(null)
  const [selectedMethodId, setSelectedMethodId] = useState<string>(agent.authMethodId || "")
  const [streamActive, setStreamActive] = useState(false)
  const [callbackInput, setCallbackInput] = useState("")
  const [credentialValues, setCredentialValues] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [revealEmail, setRevealEmail] = useState(false)
  const [logoutDialogOpen, setLogoutDialogOpen] = useState(false)

  const onAuthChangedRef = useRef(onAuthChanged)
  useEffect(() => {
    onAuthChangedRef.current = onAuthChanged
  }, [onAuthChanged])

  const lastSucceededFlowRef = useRef<string | null>(null)
  const lastRevisionRef = useRef<number>(-1)
  const prevAgentMethodIdRef = useRef<string | null | undefined>(agent.authMethodId)

  const applyIncomingState = useCallback((next: AgentAuthState, opts?: { initialLoad?: boolean }) => {
    const incomingRev = typeof next.revision === "number" ? next.revision : null
    if (incomingRev !== null && incomingRev < lastRevisionRef.current) {
      return
    }
    if (incomingRev !== null) {
      lastRevisionRef.current = incomingRev
    }

    setAuthState(next)
    if (next.methods && next.methods.length > 0) {
      setSelectedMethodId((prev) =>
        prev && next.methods!.some((m) => m.id === prev) ? prev : next.methods![0].id
      )
    }
    if (isPhaseActive(next.phase)) {
      lastSucceededFlowRef.current = null
      setStreamActive(true)
    } else if (next.phase === "succeeded") {
      setStreamActive(false)
      setCallbackInput("")
      setCredentialValues({})
      const marker = `${next.agentId}:${incomingRev ?? next.message ?? ""}`
      if (opts?.initialLoad) {
        // Already succeeded before mount — record marker without triggering redundant probe storms
        lastSucceededFlowRef.current = marker
      } else if (lastSucceededFlowRef.current !== marker) {
        lastSucceededFlowRef.current = marker
        onAuthChangedRef.current(true)
      }
    } else if (next.phase === "failed" || next.phase === "cancelled") {
      setStreamActive(false)
    }
  }, [])

  // Only sync the dropdown when agent.authMethodId itself changes (never snap back on method list refreshes)
  useEffect(() => {
    if (prevAgentMethodIdRef.current === agent.authMethodId) return
    prevAgentMethodIdRef.current = agent.authMethodId
    if (agent.authMethodId) {
      setSelectedMethodId(agent.authMethodId)
    }
  }, [agent.authMethodId])

  // Fetch initial state & methods via a one-shot request so idle agent cards never hold
  // persistent HTTP/1.1 SSE connections open (avoiding Chromium's 6-connection-per-origin limit).
  useEffect(() => {
    lastRevisionRef.current = -1
    let cancelled = false
    const loadState = async () => {
      try {
        const res = await fetch(`/api/agents/${encodeURIComponent(agent.id)}/auth/state`, {
          cache: "no-store",
        })
        if (!res.ok || cancelled) return
        const next = (await res.json()) as AgentAuthState
        if (!cancelled) {
          applyIncomingState(next, { initialLoad: true })
        }
      } catch {
        // ignore transient network errors on mount
      }
    }
    void loadState()
    return () => {
      cancelled = true
    }
  }, [agent.id, applyIncomingState])

  // Only open a live SSE stream while an authentication flow is actively running.
  useEffect(() => {
    if (!streamActive) return
    const es = new EventSource(`/api/agents/${encodeURIComponent(agent.id)}/auth/stream`)
    es.onmessage = (ev) => {
      try {
        const next = JSON.parse(ev.data) as AgentAuthState
        applyIncomingState(next)
      } catch {
        // ignore malformed frames
      }
    }
    return () => es.close()
  }, [agent.id, streamActive, applyIncomingState])

  const status: AgentAuthStatus | null = agent.authStatus ?? null
  const isFlowActive = isPhaseActive(authState?.phase)

  const acceptBrowserConsent = async (interactionId?: string) => {
    if (!authState?.flowId || !interactionId) return
    await fetch(`/api/agents/${encodeURIComponent(agent.id)}/auth/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        flowId: authState.flowId,
        interactionId,
        response: { type: "browser", action: "accept" },
      }),
    }).catch(() => {})
  }

  const openAuthUrl = async (url: string, requiresConsent?: boolean, interactionId?: string) => {
    // Do NOT pass "noopener" when opening about:blank or window.open returns null per HTML spec.
    let popup: Window | null = null
    if (!window.infloDesktop?.openExternal && requiresConsent) {
      popup = window.open("about:blank", "_blank")
    }
    if (requiresConsent && interactionId) {
      await acceptBrowserConsent(interactionId)
    }
    if (window.infloDesktop?.openExternal) {
      await window.infloDesktop.openExternal(url)
    } else if (popup) {
      popup.opener = null
      popup.location.href = url
    } else {
      window.open(url, "_blank", "noopener,noreferrer")
    }
  }

  const postAuthAction = async (
    action: string,
    body?: Record<string, unknown>
  ): Promise<{ ok: boolean; data: Record<string, unknown> }> => {
    const res = await fetch(`/api/agents/${encodeURIComponent(agent.id)}/auth/${action}`, {
      method: "POST",
      ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    return { ok: res.ok, data }
  }

  const handleStart = async () => {
    setSubmitting(true)
    try {
      const { ok, data } = await postAuthAction("start", {
        methodId: selectedMethodId || undefined,
        callbackMode: "server",
      })
      if (!ok) {
        setStreamActive(false)
        toast.error((data.error as string) || "Failed to start sign-in")
      } else if ("phase" in data) {
        applyIncomingState(data as unknown as AgentAuthState)
      }
    } catch {
      setStreamActive(false)
      toast.error("Could not reach In-Flo server to start sign-in")
    } finally {
      setSubmitting(false)
    }
  }

  const handleCancel = async () => {
    if (!authState?.flowId) {
      setStreamActive(false)
      return
    }
    try {
      const { ok, data } = await postAuthAction("cancel", { flowId: authState.flowId })
      if (ok && "phase" in data) applyIncomingState(data as unknown as AgentAuthState)
      else setStreamActive(false)
      toast.info("Sign-in cancelled")
    } catch {
      setStreamActive(false)
    }
  }

  const handleCompleteCallback = async () => {
    if (!authState?.flowId || !callbackInput.trim()) return
    setSubmitting(true)
    try {
      const { ok, data } = await postAuthAction("complete", {
        flowId: authState.flowId,
        callbackUrl: callbackInput.trim(),
      })
      if (!ok) {
        toast.error((data.error as string) || "Invalid callback or sign-in code")
      } else {
        setCallbackInput("")
        if ("phase" in data) applyIncomingState(data as unknown as AgentAuthState)
      }
    } catch {
      toast.error("Failed to submit callback")
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmitCredentials = async (interactionId: string) => {
    if (!authState?.flowId) return
    setSubmitting(true)
    const payload = { ...credentialValues }
    setCredentialValues({})
    try {
      const { ok, data } = await postAuthAction("respond", {
        flowId: authState.flowId,
        interactionId,
        response: { type: "credentials", values: payload },
      })
      if (!ok) toast.error((data.error as string) || "Failed to submit credentials")
      else if ("phase" in data) applyIncomingState(data as unknown as AgentAuthState)
    } catch {
      toast.error("Failed to submit credentials")
    } finally {
      setSubmitting(false)
    }
  }

  const handleLogout = async () => {
    setLogoutDialogOpen(false)
    setSubmitting(true)
    try {
      const { ok, data } = await postAuthAction("logout")
      if (!ok) {
        toast.error((data.error as string) || "Failed to sign out")
      } else {
        if ("phase" in data) applyIncomingState(data as unknown as AgentAuthState)
        toast.success(
          typeof data.message === "string" && data.message.trim()
            ? data.message
            : `Signed out of ${agent.name}`
        )
        onAuthChangedRef.current()
      }
    } catch {
      toast.error("Failed to sign out")
    } finally {
      setSubmitting(false)
    }
  }

  const methods = authState?.methods || []
  const selectedMethod = methods.find((m) => m.id === selectedMethodId) || methods[0] || null
  const activeMethodId = agent.authMethodId || methods[0]?.id || null
  const isCredentialsMethod = selectedMethod?.type === "credentials"
  const requiresInstalledCli = !agent.binaryDetected && !agent.authConfig?.serverUrl
  const interaction = authState?.interaction
  const showAuthMessage = Boolean(
    authState?.message &&
    authState.phase !== "idle" &&
    authState.phase !== "cancelled" &&
    !(authState.phase === "succeeded" && status?.status === "authenticated")
  )
  const isProviderKeysOnly = status?.type === "opencode_provider_keys"
  const isActiveSharedApiKeyMode =
    status?.type === "apiKey" || status?.type === "api_key" || status?.type === "gemini-api-key"
  const primaryButtonLabel =
    status?.status === "authenticated"
      ? selectedMethod && activeMethodId && selectedMethod.id !== activeMethodId
        ? isCredentialsMethod && hasSharedApiKey
          ? "Switch to saved key"
          : "Switch method"
        : isProviderKeysOnly && !isCredentialsMethod
          ? "Sign in"
          : "Reconnect / Switch"
      : isCredentialsMethod && hasSharedApiKey
        ? "Use saved key"
        : "Sign in"

  return (
    <div className="min-w-0 space-y-3 rounded-[7px] border p-3 border-[#2b2b2b] bg-[#181818]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs [overflow-wrap:anywhere]">
          {status?.status === "authenticated" ? (
            <CheckCircle2 className="size-4 shrink-0 text-[#9abbab]" />
          ) : (
            <KeyRound className="h-4 w-4 text-muted-foreground" />
          )}
          <span className="font-medium">Authentication:</span>
          {status?.status === "authenticated" ? (
            <span className="min-w-0 text-[#9abbab]">
              {status.email ? (
                <button
                  type="button"
                  onClick={() => setRevealEmail((v) => !v)}
                  className="min-w-0 text-left underline decoration-dotted underline-offset-2"
                  title="Click to reveal or hide email"
                >
                  Signed in as {revealEmail ? status.email : redactEmail(status.email)}
                </button>
              ) : (
                status.label || "Signed in"
              )}
            </span>
          ) : (
            <span className="text-muted-foreground">{status?.label || "Not signed in"}</span>
          )}
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {!isFlowActive && methods.length > 1 && (
            <select
              aria-label="Authentication method"
              value={selectedMethodId}
              disabled={requiresInstalledCli}
              onChange={(e) => {
                setSelectedMethodId(e.target.value)
                if (authState?.phase === "failed" || authState?.phase === "cancelled") {
                  setAuthState((prev) => (prev ? { ...prev, phase: "idle", message: null } : prev))
                }
              }}
              className="h-7 min-w-0 max-w-full rounded-[5px] border px-2 text-xs disabled:cursor-not-allowed disabled:opacity-50 border-[#333333] bg-[#1e1e1e]"
            >
              {methods.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          )}

          {isFlowActive ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 gap-1 text-xs"
              onClick={() => void handleCancel()}
            >
              <X className="h-3.5 w-3.5" />
              Cancel
            </Button>
          ) : (
            <>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={submitting || requiresInstalledCli}
                title={
                  requiresInstalledCli
                    ? `Install ${agent.name} CLI first to connect`
                    : isCredentialsMethod && hasSharedApiKey && sharedApiKeyHint
                      ? `Uses saved API key (${sharedApiKeyHint})`
                      : selectedMethod?.description || undefined
                }
                className="h-7 text-xs"
                onClick={() => void handleStart()}
              >
                {primaryButtonLabel}
              </Button>
              {status?.status === "authenticated" && status.canLogout !== false && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={submitting}
                  className="h-7 gap-1 text-xs text-[#d8a5a3] hover:text-[#d8a5a3]"
                  onClick={() => setLogoutDialogOpen(true)}
                >
                  <LogOut className="h-3.5 w-3.5" />
                  {isActiveSharedApiKeyMode ? "Disconnect" : "Sign out"}
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {!isFlowActive && isCredentialsMethod && sharedApiKeyHint && hasSharedApiKey ? (
        <p className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
          Shares saved API key ({sharedApiKeyHint}) — account sign-in stays isolated when switching modes.
        </p>
      ) : (
        !isFlowActive &&
        selectedMethod?.description && (
          <p className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
            {selectedMethod.description}
          </p>
        )
      )}

      {showAuthMessage && authState?.message && (
        <div
          role={authState.phase === "failed" ? "alert" : "status"}
          className={
            authState.phase === "failed"
              ? "flex items-center gap-1.5 text-xs text-[#d8a5a3]"
              : authState.phase === "verifying" || authState.phase === "starting"
                ? "flex items-center gap-1.5 text-xs text-muted-foreground"
                : "text-xs text-muted-foreground"
          }
        >
          {(authState.phase === "starting" || authState.phase === "verifying") && (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          )}
          {authState.phase === "failed" && <ShieldAlert className="h-3.5 w-3.5 shrink-0" />}
          <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{authState.message}</span>
        </div>
      )}

      {/* Polymorphic Interaction UI */}
      {interaction?.type === "browser" && (
        <div className="space-y-2 rounded-[6px] border p-3 border-[#303030] bg-[#141414]">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className="h-7 gap-1.5 text-xs"
              onClick={() => void openAuthUrl(interaction.url, interaction.requiresConsent, interaction.id)}
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Open browser
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1.5 text-xs"
              onClick={() => {
                void navigator.clipboard.writeText(interaction.url)
                if (interaction.requiresConsent) {
                  void acceptBrowserConsent(interaction.id)
                }
                toast.success("Copied sign-in link")
              }}
            >
              <Copy className="h-3.5 w-3.5" />
              Copy sign-in link
            </Button>
          </div>

          {interaction.acceptsCallback && (
            <form
              className="flex items-center gap-2 pt-1"
              onSubmit={(e) => {
                e.preventDefault()
                void handleCompleteCallback()
              }}
            >
              <Input
                type={agent.authDriver === "claude" ? "password" : "text"}
                aria-label={
                  agent.authDriver === "claude" ? "One-time sign-in code" : "Sign-in code or callback URL"
                }
                value={callbackInput}
                onChange={(e) => setCallbackInput(e.target.value)}
                placeholder={
                  agent.authDriver === "claude"
                    ? "Paste one-time sign-in code..."
                    : "Paste sign-in code or callback URL..."
                }
                className="h-8 min-w-0 text-xs border-[#333333]"
              />
              <Button
                type="submit"
                size="sm"
                disabled={submitting || !callbackInput.trim()}
                className="h-8 min-w-0 text-xs border-[#333333]"
              >
                Submit
              </Button>
            </form>
          )}
        </div>
      )}

      {interaction?.type === "deviceCode" && (
        <div className="space-y-2 rounded-[6px] border p-3 border-[#303030] bg-[#141414]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                One-time verification code
              </p>
              <p className="select-all font-mono text-lg font-semibold tracking-widest [overflow-wrap:anywhere]">
                {interaction.userCode}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 text-xs"
              onClick={() => {
                void navigator.clipboard.writeText(interaction.userCode)
                toast.success("Copied code")
              }}
            >
              <Copy className="h-3.5 w-3.5" />
              Copy code
            </Button>
          </div>
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 text-xs"
            onClick={() => void openAuthUrl(interaction.url)}
          >
            <ExternalLink className="h-3.5 w-3.5" />
            Open browser to enter code
          </Button>
        </div>
      )}

      {interaction?.type === "credentials" && (
        <form
          className="space-y-2.5 rounded-[6px] border p-3 border-[#303030] bg-[#141414]"
          onSubmit={(e) => {
            e.preventDefault()
            void handleSubmitCredentials(interaction.id)
          }}
        >
          {interaction.fields.map((field) => (
            <div key={field.name} className="space-y-1">
              <Label className="text-xs">{field.label}</Label>
              <Input
                type={field.secret ? "password" : "text"}
                aria-label={field.label}
                value={credentialValues[field.name] || ""}
                onChange={(e) => setCredentialValues((prev) => ({ ...prev, [field.name]: e.target.value }))}
                autoComplete="off"
                className="h-8 min-w-0 text-xs border-[#333333]"
              />
            </div>
          ))}
          <Button type="submit" size="sm" disabled={submitting} className="h-7 text-xs">
            Save & Verify
          </Button>
        </form>
      )}

      {interaction?.type === "terminal" && (
        <AgentAuthTerminal
          output={interaction.output}
          outputOffset={interaction.outputOffset}
          visible={visible}
          onSendInput={async (data) => {
            if (!authState?.flowId) return
            const res = await fetch(`/api/agents/${encodeURIComponent(agent.id)}/auth/respond`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                flowId: authState.flowId,
                interactionId: interaction.id,
                response: { type: "terminal", data },
              }),
            })
            if (!res.ok) {
              const err = await res.json().catch(() => ({}))
              throw new Error(err.error || "Failed to send terminal input")
            }
          }}
        />
      )}

      <Dialog open={logoutDialogOpen} onOpenChange={setLogoutDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {isActiveSharedApiKeyMode
                ? `Disconnect ${agent.name} from shared API key?`
                : `Sign out of ${agent.name}?`}
            </DialogTitle>
            <DialogDescription>
              {isActiveSharedApiKeyMode
                ? `Active threads running on ${agent.name} will stop. Your saved API key in Providers and any separate account sign-in will remain intact.`
                : `Any active threads currently running on ${agent.name} (or sharing this sign-in) will stop immediately. Your conversation history and workspace files will be preserved.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setLogoutDialogOpen(false)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={() => void handleLogout()}>
              {isActiveSharedApiKeyMode ? "Disconnect" : "Sign out"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
})
