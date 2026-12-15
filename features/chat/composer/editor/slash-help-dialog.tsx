"use client"

import * as React from "react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { ComposerCommandItem } from "@/features/chat/composer/editor/composer-command-menu"

interface SlashHelpDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  agentLabel: string
  agentNotice?: string | null
  commands: Array<Exclude<ComposerCommandItem, { type: "path" }>>
}

export function SlashHelpDialog({
  open,
  onOpenChange,
  agentLabel,
  agentNotice,
  commands,
}: SlashHelpDialogProps) {
  if (!open) return null
  const agentItems = commands.filter((c) => c.type === "agent-slash-command")
  const workspaceItems = commands.filter((c) => c.type === "slash-command")

  const sections = [
    { title: `${agentLabel} Commands`, items: agentItems.filter((c) => c.command.kind !== "skill") },
    { title: `${agentLabel} Skills`, items: agentItems.filter((c) => c.command.kind === "skill") },
    { title: "Workspace & Composer Commands", items: workspaceItems },
  ]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg border-[#323232] shadow-none">
        <DialogHeader>
          <DialogTitle>Slash Commands</DialogTitle>
          <DialogDescription>Available commands for {agentLabel} in this workspace.</DialogDescription>
        </DialogHeader>

        <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1 text-xs">
          {agentNotice && (
            <p role="status" className="text-muted-foreground">
              {agentNotice}
            </p>
          )}
          {sections.map(
            ({ title, items }) =>
              items.length > 0 && (
                <div key={title} className="space-y-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {title}
                  </div>
                  <div className="divide-y rounded-lg border divide-border border-[#323232]">
                    {items.map((item) => (
                      <div key={item.id} className="flex items-baseline justify-between gap-3 px-3 py-2">
                        <div className="min-w-0">
                          <span className="font-mono font-medium text-foreground">{item.label}</span>
                          {item.inputHint && (
                            <span className="ml-1.5 font-mono text-[11px] text-muted-foreground">
                              [{item.inputHint}]
                            </span>
                          )}
                          {item.description && (
                            <p className="mt-0.5 text-muted-foreground">{item.description}</p>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
