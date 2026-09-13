import { NextRequest, NextResponse } from "next/server"
import { createDocumentBank, listDocumentBanks } from "@/server/db"

export const runtime = "nodejs"

export async function GET() {
  return NextResponse.json(listDocumentBanks())
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}))
  const name = typeof body.name === "string" ? body.name.trim() : ""
  if (!name) {
    return NextResponse.json({ error: "Bank name is required" }, { status: 400 })
  }
  return NextResponse.json(createDocumentBank(name))
}
