"use client"

import { useEffect, useRef, useState } from "react"
import { Send, Terminal as TerminalIcon } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

interface AgentAuthTerminalProps {
  output: string
  outputOffset: number
  visible: boolean
  onSendInput: (data: string) => Promise<void>
}

function stripAnsiForDisplay(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
}

export function AgentAuthTerminal({ output, outputOffset, visible, onSendInput }: AgentAuthTerminalProps) {
  const [lineInput, setLineInput] = useState("")
  const [sending, setSending] = useState(false)
  const preRef = useRef<HTMLPreElement>(null)

  useEffect(() => {
    const el = preRef.current
    if (visible && el) {
      el.scrollTop = el.scrollHeight
    }
  }, [output, outputOffset, visible])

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
    <div className="min-w-0 space-y-2 rounded-[7px] border p-3 text-foreground border-[#303030] bg-[#161616]">
      <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1.5 font-medium">
          <TerminalIcon className="h-3.5 w-3.5" />
          Interactive Sign-In Terminal
        </span>
        <button
          type="button"
          className="rounded-[5px] px-1.5 py-0.5 text-[11px] hover:text-foreground hover:bg-[#282828]"
          onClick={() => void sendChunked("\u0003")}
        >
          Send Ctrl+C
        </button>
      </div>
      <pre
        ref={preRef}
        className="max-h-56 min-h-[120px] overflow-auto rounded-[5px] border p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] border-[#292929] bg-[#111111]"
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
          aria-label="Sign-in terminal response"
          value={lineInput}
          onChange={(e) => setLineInput(e.target.value)}
          placeholder="Type response and press Enter..."
          disabled={sending}
          className="h-8 min-w-0 flex-1 font-mono text-xs border-[#333333] bg-[#1e1e1e]"
        />
        <Button
          type="submit"
          size="sm"
          variant="secondary"
          aria-label="Send terminal response"
          disabled={sending}
          className="h-8 shrink-0 px-2.5"
        >
          <Send className="h-3.5 w-3.5" />
        </Button>
      </form>
    </div>
  )
}
