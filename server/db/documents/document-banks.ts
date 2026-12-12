import { v4 as uuidv4 } from "uuid"
import type { DocumentBank } from "@/shared/contracts/documents"
import { stmt } from "@/server/db/core/statements"
import { getDb } from "@/server/db/core/connection"
import { nowIso } from "@/server/db/core/serialization"

// ── Document Banks ───────────────────────────────────────────────────────────

type DocBankRow = { id: string; name: string; created_at: string; updated_at: string }
type DocFileRow = {
  id: string
  bank_id?: string
  name: string
  tokens: number
  chunks: number
  uploaded_at: string
}

const mapDocFile = (f: DocFileRow) => ({
  id: f.id,
  name: f.name,
  tokens: f.tokens,
  chunks: f.chunks,
  uploadedAt: f.uploaded_at,
})

export function listDocumentBanks(): DocumentBank[] {
  const db = getDb()
  const banks = stmt(
    db,
    "SELECT * FROM document_banks ORDER BY created_at DESC"
  ).all() as unknown as DocBankRow[]
  const files = stmt(
    db,
    "SELECT id, bank_id, name, tokens, chunks, uploaded_at FROM document_files WHERE bank_id IS NOT NULL ORDER BY uploaded_at DESC"
  ).all() as unknown as DocFileRow[]
  const byBank = new Map<string, DocumentBank["files"]>()
  for (const f of files) {
    const list = byBank.get(f.bank_id!) ?? []
    list.push(mapDocFile(f))
    byBank.set(f.bank_id!, list)
  }
  return banks.map((b) => ({
    id: b.id,
    name: b.name,
    files: byBank.get(b.id) || [],
    createdAt: b.created_at,
    updatedAt: b.updated_at,
  }))
}

export function getDocumentBank(bankId: string): DocumentBank | null {
  const db = getDb()
  const bank = stmt(db, "SELECT * FROM document_banks WHERE id = ?").get(bankId) as DocBankRow | undefined
  if (!bank) return null
  const files = stmt(
    db,
    "SELECT id, name, tokens, chunks, uploaded_at FROM document_files WHERE bank_id = ? ORDER BY uploaded_at DESC"
  ).all(bankId) as unknown as DocFileRow[]
  return {
    id: bank.id,
    name: bank.name,
    files: files.map(mapDocFile),
    createdAt: bank.created_at,
    updatedAt: bank.updated_at,
  }
}

// Called inside the transaction that persists the first turn using draft uploads.
export function attachDraftFiles(threadId: string, fileIds: string[]): void {
  if (!fileIds.length) return
  const db = getDb()
  const claimed = stmt(
    db,
    `UPDATE document_files SET thread_id = ?, draft_id = NULL
    WHERE bank_id IS NULL AND thread_id IS NULL AND id IN (SELECT value FROM json_each(?))
    RETURNING id`
  ).all(threadId, JSON.stringify(fileIds)) as Array<{ id: string }>
  if (claimed.length) {
    stmt(
      db,
      "UPDATE document_chunks SET thread_id = ? WHERE file_id IN (SELECT value FROM json_each(?))"
    ).run(threadId, JSON.stringify(claimed.map((f) => f.id)))
  }
}

export function getBankFileId(bankId: string, filename: string): string | undefined {
  const row = stmt(getDb(), "SELECT id FROM document_files WHERE bank_id = ? AND name = ? LIMIT 1").get(
    bankId,
    filename
  ) as { id: string } | undefined
  return row?.id
}

export function createDocumentBank(name: string): DocumentBank {
  const id = uuidv4()
  const now = nowIso()
  stmt(getDb(), "INSERT INTO document_banks (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    id,
    name,
    now,
    now
  )
  return { id, name, files: [], createdAt: now, updatedAt: now }
}

export function renameDocumentBank(bankId: string, name: string): DocumentBank | null {
  const res = stmt(getDb(), "UPDATE document_banks SET name = ?, updated_at = ? WHERE id = ?").run(
    name,
    nowIso(),
    bankId
  )
  return Number(res.changes) > 0 ? getDocumentBank(bankId) : null
}

export function deleteDocumentBank(bankId: string): boolean {
  return Number(stmt(getDb(), "DELETE FROM document_banks WHERE id = ?").run(bankId).changes) > 0
}
