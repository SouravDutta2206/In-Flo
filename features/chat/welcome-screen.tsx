"use client"

import { Code2, Sparkles, BookOpen, Compass, Terminal, FolderGit2, type LucideIcon } from "lucide-react"
import { useState } from "react"
import { useChat } from "@/features/chat/use-chat"
import { cn } from "@/lib/utils"

const CHAT_PROMPTS: Record<string, string[]> = {
  Default: [
    "Summarize the key takeaways from my active Document Banks",
    "Compare the trade-offs between SQLite WAL mode and PostgreSQL for local-first apps",
    "Help me draft a concise RFC for a new feature",
    "Research the latest benchmarks for local coding LLMs",
  ],
  Write: [
    "Draft a clear engineering design doc outline for an event-driven architecture",
    "Rewrite this paragraph to be punchier and more direct",
    "Create a structured release note from a list of changes",
    "Outline a technical blog post explaining RAG retrieval pipelines",
  ],
  Research: [
    "Deep-dive comparison of modern TypeScript state management libraries",
    "What are the best practices for hybrid BM25 + vector search?",
    "Analyze current trends in local-first AI developer tools",
    "Explain how Agent Client Protocol (ACP) differs from MCP",
  ],
  Learn: [
    "Explain how SQLite FTS5 indexing and BM25 ranking work under the hood",
    "Walk me through React 19 concurrent rendering and transitions",
    "How do KV caches and context windows affect local Ollama inference speed?",
    "Explain Server-Sent Events vs WebSockets for streaming LLM responses",
  ],
}

const CODE_PROMPTS: Record<string, string[]> = {
  Default: [
    "Explore the codebase structure and summarize the architecture",
    "Find any TypeScript type errors or potential bugs in recent changes",
    "Review git status and summarize uncommitted changes",
    "Help me plan and implement a new feature in this project",
  ],
  Explore: [
    "Map out the main entry points and data flow of this repository",
    "Search for all API routes and document their request/response shapes",
    "Explain how state management and persistence work in this codebase",
    "List the key dependencies and what each one is used for",
  ],
  Build: [
    "Add unit tests for the core business logic modules",
    "Refactor duplicated helper functions into a shared utility",
    "Audit error handling across the server routes",
    "Optimize slow database queries or file I/O paths",
  ],
  Debug: [
    "Run the typecheck and lint scripts and fix any issues",
    "Trace where a specific state update or API call originates",
    "Check for memory leaks or uncleaned event listeners in React hooks",
    "Inspect edge cases in input validation and error responses",
  ],
}

const CHAT_CATEGORIES: { id: string; icon: LucideIcon; label: string }[] = [
  { id: "Write", icon: Sparkles, label: "Write" },
  { id: "Research", icon: Compass, label: "Research" },
  { id: "Learn", icon: BookOpen, label: "Learn" },
]

const CODE_CATEGORIES: { id: string; icon: LucideIcon; label: string }[] = [
  { id: "Explore", icon: FolderGit2, label: "Explore" },
  { id: "Build", icon: Code2, label: "Build" },
  { id: "Debug", icon: Terminal, label: "Debug" },
]

interface WelcomeScreenProps {
  onSentenceClick: (sentence: string) => void
}

export function WelcomeScreen({ onSentenceClick }: WelcomeScreenProps) {
  const { activeSpace, projects, currentProjectId } = useChat((state) => ({
    activeSpace: state.activeSpace,
    projects: state.projects,
    currentProjectId: state.currentThread?.projectId,
  }))
  const [activeCategory, setActiveCategory] = useState<string | null>(null)

  const categories = activeSpace === "code" ? CODE_CATEGORIES : CHAT_CATEGORIES
  const promptMap = activeSpace === "code" ? CODE_PROMPTS : CHAT_PROMPTS
  const prompts = (activeCategory && promptMap[activeCategory]) || promptMap.Default

  const activeProject =
    activeSpace === "code" ? projects.find((p) => p.id === currentProjectId) || projects[0] : null

  return (
    <div className="flex flex-col items-center justify-center flex-1 py-8">
      <div className="w-full max-w-xl space-y-6">
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-1.5 text-2xs font-mono uppercase tracking-wider text-muted-foreground">
            {activeSpace === "code" ? (
              <>
                <Code2 className="h-3.5 w-3.5" />
                <span>Code Space{activeProject ? ` · ${activeProject.name}` : ""}</span>
              </>
            ) : (
              <>
                <Sparkles className="h-3.5 w-3.5" />
                <span>Chat Space</span>
              </>
            )}
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            {activeSpace === "code" ? "What are we building?" : "How can I help you today?"}
          </h1>
        </div>

        {/* Compact category pills */}
        <div className="flex items-center gap-1.5 flex-wrap">
          {categories.map(({ id, icon: Icon, label }) => {
            const selected = activeCategory === id
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveCategory(selected ? null : id)}
                className={cn(
                  "inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md text-xs font-medium border transition-colors",
                  selected
                    ? "bg-foreground text-background border-foreground"
                    : "bg-card text-muted-foreground border-border hover:text-foreground hover:bg-accent"
                )}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{label}</span>
              </button>
            )
          })}
        </div>

        {/* Suggestion list */}
        <div className="divide-y divide-border/60 border border-border/80 rounded-lg bg-card/50 overflow-hidden">
          {prompts.map((prompt) => (
            <button
              key={prompt}
              type="button"
              onClick={() => onSentenceClick(prompt)}
              className="w-full text-left px-3.5 py-2.5 text-xs sm:text-[13px] text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-colors"
            >
              {prompt}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
