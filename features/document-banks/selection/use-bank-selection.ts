import type { ChatState } from "@/features/chat/use-chat-state"
import type React from "react"
import { useCallback } from "react"
import type { DocumentBank, SelectedDocumentBank } from "@/shared/contracts/documents"
import type { Thread } from "@/shared/contracts/threads"

interface BankSelectionOptions extends Pick<
  ChatState,
  "navigationRef" | "currentThreadRef" | "banksCatalogRef" | "setSelectedDocumentBanksState"
> {
  fetchBanksCatalog: () => Promise<DocumentBank[]>
}

export function useBankSelection({
  navigationRef,
  currentThreadRef,
  banksCatalogRef,
  setSelectedDocumentBanksState,
  fetchBanksCatalog,
}: BankSelectionOptions) {
  const syncBanksFromThread = useCallback(
    async (thread: Thread | null) => {
      const navigation = navigationRef.current
      if (!thread || !thread.selectedBankIds || thread.selectedBankIds.length === 0) {
        setSelectedDocumentBanksState([])
        return
      }
      const catalog = banksCatalogRef.current.length > 0 ? banksCatalogRef.current : await fetchBanksCatalog()
      if (navigation !== navigationRef.current) return
      const byId = new Map(catalog.map((b) => [b.id, b]))
      const resolved: SelectedDocumentBank[] = thread.selectedBankIds
        .map((id) => byId.get(id))
        .filter((b): b is DocumentBank => Boolean(b))
        .map((b) => ({ id: b.id, name: b.name }))
      setSelectedDocumentBanksState(resolved)
    },
    [banksCatalogRef, fetchBanksCatalog, navigationRef, setSelectedDocumentBanksState]
  )

  const setSelectedDocumentBanks: React.Dispatch<React.SetStateAction<SelectedDocumentBank[]>> = useCallback(
    (action) => {
      setSelectedDocumentBanksState((prev) => {
        const next = typeof action === "function" ? action(prev) : action
        const cur = currentThreadRef.current
        if (cur && !cur.ephemeral) {
          const ids = next.map((b) => b.id)
          void fetch(`/api/threads/${cur.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ selectedBankIds: ids }),
          }).catch(() => {})
        }
        return next
      })
    },
    [currentThreadRef, setSelectedDocumentBanksState]
  )
  return { syncBanksFromThread, setSelectedDocumentBanks }
}
