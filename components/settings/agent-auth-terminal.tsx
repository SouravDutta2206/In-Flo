"use client"

import { useEffect, useRef, useState } from "react"
import { Send, Terminal as TerminalIcon } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

interface AgentAuthTerminalProps {
  output: string
  outputOffset: number
  onSendInput: (data: string) => Promise<void>
}

function stripAnsiForDisplay(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
}

export function AgentAuthTerminal({
  output,
  outputOffset,
  onSendInput,
}: AgentAuthTerminalProps) {
  const [lineInput, setLineInput] = useState("")
  const [sending, setSending] = useState(false)
  const preRef = useRef<HTMLPreElement>(null)

  useEffect(() => {
    const el = preRef.current
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  }, [output, outputOffset])

  const sendChunked = async (data: string) => {
    setSending(true)
    try {
      const CHUNK = 4096
      for (let i = 0; i < data.length; i += CHUNK) {
        await onSendInput(data.slice(i, i + CHUNK))
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send input to sign-in terminal")
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="space-y-2 rounded-lg border border-border bg-zinc-950 p-3 text-zinc-100">
      <div className="flex items-center justify-between text-[11px] text-zinc-400">
        <span className="flex items-center gap-1.5 font-medium">
          <TerminalIcon className="h-3.5 w-3.5" />
          Interactive Sign-In Terminal
        </span>
        <button
          type="button"
          className="rounded px-1.5 py-0.5 text-[10px] hover:bg-zinc-800 hover:text-zinc-200"
          onClick={() => void sendChunked("\u0003")}
        >
          Send Ctrl+C
        </button>
      </div>
      <pre
        ref={preRef}
        className="max-h-56 min-h-[120px] overflow-auto whitespace-pre-wrap break-words rounded bg-black/50 p-2 font-mono text-xs leading-relaxed text-zinc-200"
      >
        {stripAnsiForDisplay(output) || "Starting sign-in process..."}
      </pre>
      <form
        className="flex items-center gap-1.5"
        onSubmit={(e) => {
          e.preventDefault()
          const toSend = `${lineInput}\n`
          setLineInput("")
          void sendChunked(toSend)
        }}
      >
        <Input
          value={lineInput}
          onChange={(e) => setLineInput(e.target.value)}
          placeholder="Type response and press Enter..."
          disabled={sending}
          className="h-8 border-zinc-800 bg-zinc-900 font-mono text-xs text-zinc-100 placeholder:text-zinc-500"
        />
        <Button type="submit" size="sm" variant="secondary" disabled={sending} className="h-8 px-2.5">
          <Send className="h-3.5 w-3.5" />
        </Button>
      </form>
    </div>
  )
}
