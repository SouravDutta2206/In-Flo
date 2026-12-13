import { useEffect, useState } from "react"
import { toast } from "sonner"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import type { DocumentBank } from "@/shared/contracts/documents"

export async function fetchBankCatalog(signal?: AbortSignal): Promise<DocumentBank[]> {
  const response = await fetch("/api/document-banks", { signal })
  if (!response.ok) throw new Error("Failed to load document banks")
  const data = await response.json()
  const banks = Array.isArray(data) ? data : data?.banks
  if (!Array.isArray(banks)) throw new Error("Invalid document bank list")
  return banks
}

export async function saveBank(name: string, id?: string): Promise<DocumentBank> {
  const endpoint = id ? "/api/document-banks/" + encodeURIComponent(id) : "/api/document-banks"
  const response = await fetch(endpoint, {
    method: id ? "PATCH" : "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  })
  if (!response.ok) throw new Error("Failed to save document bank")
  return response.json()
}

export async function deleteBank(id: string) {
  const response = await fetch("/api/document-banks/" + encodeURIComponent(id), { method: "DELETE" })
  if (!response.ok) throw new Error("Failed to delete document bank")
}

export function useBankList() {
  const tick = useRightPanelStore((state) => state.banksRefreshTick)
  const refresh = useRightPanelStore((state) => state.bumpBanksRefreshTick)
  const [banks, setBanks] = useState<DocumentBank[]>([])
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    void fetchBankCatalog(controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setBanks(result)
      })
      .catch(() => {
        if (!controller.signal.aborted) toast.error("Failed to load document banks")
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [tick])
  return { banks, loading, refresh }
}
