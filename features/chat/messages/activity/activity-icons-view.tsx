import React from "react"
import {
  AlertCircle,
  BookOpen,
  FilePen,
  FileText,
  FolderOpen,
  Globe,
  Lightbulb,
  Loader2,
  Search,
  Terminal,
  Wrench,
} from "lucide-react"
import { FileEntryIcon } from "@/components/files/file-entry-icon"
import {
  classifyToolAction,
  extractFilePathFromArgs,
  type ToolCallPart,
  type ToolGroupAction,
} from "@/features/chat/messages/activity/work-summary"

export function getSummaryKindIcon(
  kind: ToolGroupAction | "reasoning" | "mixed",
  hasFailure: boolean
): React.ReactNode {
  if (hasFailure) {
    return <AlertCircle className="h-3.5 w-3.5 text-tool-error-icon" />
  }
  switch (kind) {
    case "reasoning":
      return <Lightbulb className="h-3.5 w-3.5" />
    case "read":
      return <FileText className="h-3.5 w-3.5" />
    case "edit":
      return <FilePen className="h-3.5 w-3.5" />
    case "command":
      return <Terminal className="h-3.5 w-3.5" />
    case "code-search":
      return <Search className="h-3.5 w-3.5" />
    case "file-search":
      return <FolderOpen className="h-3.5 w-3.5" />
    case "web-search":
    case "browser":
      return <Globe className="h-3.5 w-3.5" />
    case "docs":
      return <BookOpen className="h-3.5 w-3.5" />
    default:
      return <Wrench className="h-3.5 w-3.5" />
  }
}

export function getToolIcon(part: ToolCallPart, isRunning: boolean): React.ReactNode {
  if (isRunning) {
    return <Loader2 className="h-3.5 w-3.5 animate-spin text-icon-muted" />
  }
  if (part.status === "error" || part.status === "denied") {
    return <AlertCircle className="h-3.5 w-3.5 text-tool-error-icon" />
  }
  const cat = classifyToolAction(part.name)
  const filePath = extractFilePathFromArgs(part.args || {})
  if ((cat === "read" || cat === "edit") && filePath) {
    return <FileEntryIcon pathValue={filePath} kind="file" className="h-3.5 w-3.5 shrink-0" />
  }
  return getSummaryKindIcon(cat, false)
}
