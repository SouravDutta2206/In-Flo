import { NextRequest, NextResponse } from "next/server"
import { deleteDocumentBank, renameDocumentBank } from "@/server/db"
import { invalidateVectorCache } from "@/server/rag/documents"

export const runtime = "nodejs"

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ bankId: string }> }
) {
  const { bankId } = await context.params
  const body = await req.json().catch(() => ({}))
  const name = typeof body.name === "string" ? body.name.trim() : ""
  if (!name) {
    return NextResponse.json({ error: "Bank name is required" }, { status: 400 })
  }
  const updated = renameDocumentBank(bankId, name)
  if (!updated) {
    return NextResponse.json({ error: "Bank not found" }, { status: 404 })
  }
  return NextResponse.json(updated)
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ bankId: string }> }
) {
  const { bankId } = await context.params
  const deleted = deleteDocumentBank(bankId)
  if (!deleted) {
    return NextResponse.json({ error: "Bank not found" }, { status: 404 })
  }
  invalidateVectorCache({ bankId })
  return NextResponse.json({ status: "deleted", bankId })
}
