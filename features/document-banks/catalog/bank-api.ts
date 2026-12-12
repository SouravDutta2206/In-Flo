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
