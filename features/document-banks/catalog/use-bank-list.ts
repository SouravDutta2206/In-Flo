import { useEffect, useState } from "react"
import { toast } from "sonner"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import type { DocumentBank } from "@/shared/contracts/documents"

let cachedCatalog: { tick: number; banks: DocumentBank[] } | null = null
let inflightCatalog: { tick: number; promise: Promise<DocumentBank[]> } | null = null

export function invalidateBankCatalogCache() {
  cachedCatalog = null
  inflightCatalog = null
}

async function requestBankCatalog(signal?: AbortSignal): Promise<DocumentBank[]> {
  const response = await fetch("/api/document-banks", { signal })
  if (!response.ok) throw new Error("Failed to load document banks")
  const data = await response.json()
  const banks = Array.isArray(data) ? data : data?.banks
  if (!Array.isArray(banks)) throw new Error("Invalid document bank list")
  return banks
}

export async function fetchBankCatalog(options?: { force?: boolean }): Promise<DocumentBank[]> {
  const tick = useRightPanelStore.getState().banksRefreshTick
  if (!options?.force) {
    if (cachedCatalog && cachedCatalog.tick === tick) return cachedCatalog.banks
    if (inflightCatalog && inflightCatalog.tick === tick) return inflightCatalog.promise
  }

  const request = requestBankCatalog()
  const entry = { tick, promise: request }
  inflightCatalog = entry

  try {
    const banks = await request
    if (useRightPanelStore.getState().banksRefreshTick === tick) {
      cachedCatalog = { tick, banks }
    }
    return banks
  } finally {
    if (inflightCatalog === entry) inflightCatalog = null
  }
}

export async function saveBank(name: string, id?: string): Promise<DocumentBank> {
  const endpoint = id ? "/api/document-banks/" + encodeURIComponent(id) : "/api/document-banks"
  const response = await fetch(endpoint, {
    method: id ? "PATCH" : "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  })
  if (!response.ok) throw new Error("Failed to save document bank")
  invalidateBankCatalogCache()
  return response.json()
}

export async function deleteBank(id: string) {
  const response = await fetch("/api/document-banks/" + encodeURIComponent(id), { method: "DELETE" })
  if (!response.ok) throw new Error("Failed to delete document bank")
  invalidateBankCatalogCache()
}

export function useBankList() {
  const tick = useRightPanelStore((state) => state.banksRefreshTick)
  const refresh = useRightPanelStore((state) => state.bumpBanksRefreshTick)
  const [banks, setBanks] = useState<DocumentBank[]>(() =>
    cachedCatalog && cachedCatalog.tick === tick ? cachedCatalog.banks : []
  )
  const [loading, setLoading] = useState(() => !(cachedCatalog && cachedCatalog.tick === tick))
  useEffect(() => {
    if (cachedCatalog && cachedCatalog.tick === tick) {
      setBanks(cachedCatalog.banks)
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    void fetchBankCatalog()
      .then((result) => {
        if (!cancelled) setBanks(result)
      })
      .catch(() => {
        if (!cancelled) toast.error("Failed to load document banks")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [tick])
  return { banks, loading, refresh }
}
