import type { ChatState } from "@/features/chat/use-chat-state"
import type React from "react"
import { useCallback, useRef } from "react"
import { toast } from "sonner"
import type { DocumentBank, SelectedDocumentBank } from "@/shared/contracts/documents"
import type { Thread } from "@/shared/contracts/threads"

interface BankSelectionOptions extends Pick<
  ChatState,
  | "navigationRef"
  | "currentThreadRef"
  | "banksCatalogRef"
  | "selectedDocumentBanks"
  | "setSelectedDocumentBanksState"
> {
  fetchBanksCatalog: () => Promise<DocumentBank[]>
}

export function useBankSelection({
  navigationRef,
  currentThreadRef,
  banksCatalogRef,
  selectedDocumentBanks,
  setSelectedDocumentBanksState,
  fetchBanksCatalog,
}: BankSelectionOptions) {
  const selectedBanksRef = useRef(selectedDocumentBanks)
  selectedBanksRef.current = selectedDocumentBanks
  const confirmedBanksRef = useRef<SelectedDocumentBank[]>(selectedDocumentBanks)

  const syncBanksFromThread = useCallback(
    async (thread: Thread | null) => {
      const navigation = navigationRef.current
      if (!thread || !thread.selectedBankIds || thread.selectedBankIds.length === 0) {
        selectedBanksRef.current = confirmedBanksRef.current = []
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
      selectedBanksRef.current = confirmedBanksRef.current = resolved
      setSelectedDocumentBanksState(resolved)
    },
    [banksCatalogRef, fetchBanksCatalog, navigationRef, setSelectedDocumentBanksState]
  )

  const setSelectedDocumentBanks: React.Dispatch<React.SetStateAction<SelectedDocumentBank[]>> = useCallback(
    (action) => {
      const next = typeof action === "function" ? action(selectedBanksRef.current) : action
      selectedBanksRef.current = next
      setSelectedDocumentBanksState(next)

      const cur = currentThreadRef.current
      if (!cur || cur.ephemeral) {
        confirmedBanksRef.current = next
        return
      }
      const threadId = cur.id
      const navigation = navigationRef.current
      void fetch(`/api/threads/${threadId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedBankIds: next.map((b) => b.id) }),
      })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          if (navigation === navigationRef.current && currentThreadRef.current?.id === threadId) {
            confirmedBanksRef.current = next
          }
        })
        .catch(() => {
          if (navigation === navigationRef.current && currentThreadRef.current?.id === threadId) {
            selectedBanksRef.current = confirmedBanksRef.current
            setSelectedDocumentBanksState(confirmedBanksRef.current)
            toast.error("Failed to update selected document banks")
          }
        })
    },
    [currentThreadRef, navigationRef, setSelectedDocumentBanksState]
  )
  return { syncBanksFromThread, setSelectedDocumentBanks }
}
