"use client"
import { createContext, useContext } from "react"
import { useStore, type StoreApi } from "zustand"
import { useShallow } from "zustand/react/shallow"
import type { ChatContextType } from "./chat-contract"

export const ChatContext = createContext<StoreApi<ChatContextType> | null>(null)

export function useChat<T>(select: (state: ChatContextType) => T): T {
  const store = useContext(ChatContext)
  if (!store) throw new Error("useChat must be used within a ChatProvider")
  return useStore(store, useShallow(select))
}
