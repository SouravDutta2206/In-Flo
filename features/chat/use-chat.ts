"use client"
import { createContext, useContext, useSyncExternalStore } from "react"
import { useStore, type StoreApi } from "zustand"
import { useShallow } from "zustand/react/shallow"
import type { ChatContextType } from "./chat-contract"
import type { createThreadStore } from "./streaming/thread-store"

export const ThreadContext = createContext<ReturnType<typeof createThreadStore>["timeline"] | null>(null)

export function useLiveMessages(threadId: string) {
  const store = useContext(ThreadContext)
  if (!store) throw new Error("useLiveMessages must be used within a ChatProvider")
  const { live } = useSyncExternalStore(store.subscribe, store.getState, store.getInitialState)
  return live?.id === threadId ? live.messages : undefined
}

export const ChatContext = createContext<StoreApi<ChatContextType> | null>(null)

export function useChat<T>(select: (state: ChatContextType) => T): T {
  const store = useContext(ChatContext)
  if (!store) throw new Error("useChat must be used within a ChatProvider")
  return useStore(store, useShallow(select))
}
