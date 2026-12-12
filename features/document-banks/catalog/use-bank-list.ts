import { useEffect, useState } from "react"
import { toast } from "sonner"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import type { DocumentBank } from "@/shared/contracts/documents"
import { fetchBankCatalog } from "./bank-api"

export function useBankList() {
  const tick = useRightPanelStore((state) => state.refreshTick)
  const refresh = useRightPanelStore((state) => state.bumpRefreshTick)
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
