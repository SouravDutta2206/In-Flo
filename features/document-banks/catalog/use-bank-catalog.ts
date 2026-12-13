import { fetchBankCatalog } from "./use-bank-list"
import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import type { DocumentBank } from "@/shared/contracts/documents"

type BankCatalogOptions = Pick<ChatState, "banksCatalogRef">

export function useBankCatalog({ banksCatalogRef }: BankCatalogOptions) {
  const fetchBanksCatalog = useCallback(async (): Promise<DocumentBank[]> => {
    try {
      const banks = await fetchBankCatalog()
      banksCatalogRef.current = banks
      return banks
    } catch {
      return banksCatalogRef.current
    }
  }, [banksCatalogRef])
  return { fetchBanksCatalog }
}
