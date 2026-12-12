import { useState, useEffect, useRef } from "react"
import { toast } from "sonner"
interface SearchHit {
  filename: string
  page: number
  score: number
  content: string
}

export function useBankSearch(bankId: string) {
  const [searchQuery, setSearchQuery] = useState("")
  const [searching, setSearching] = useState(false)
  const [searchHits, setSearchHits] = useState<SearchHit[] | null>(null)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  async function handleTestSearch() {
    const query = searchQuery.trim()
    if (!query) return
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setSearching(true)
    try {
      const res = await fetch("/api/document-banks/" + encodeURIComponent(bankId) + "/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, topK: 5 }),
        signal: controller.signal,
      })
      const data = await res.json()
      if (controller.signal.aborted) return
      if (!res.ok) {
        toast.error(data.error || "Search failed")
        return
      }
      setSearchHits(data.results || [])
    } catch {
      if (!controller.signal.aborted) toast.error("Search failed")
    } finally {
      if (!controller.signal.aborted) setSearching(false)
    }
  }
  return { searchQuery, setSearchQuery, searching, searchHits, handleTestSearch }
}
