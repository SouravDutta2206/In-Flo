import { NextRequest, NextResponse } from "next/server"
import { deleteMessagePair, truncateThreadFromMessage } from "@/server/db"

export const runtime = "nodejs"

export async function DELETE(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params
  const { searchParams } = req.nextUrl
  const messageId = searchParams.get("messageId")
  const action = searchParams.get("action") || "pair"

  if (!messageId) {
    return NextResponse.json({ error: "messageId is required" }, { status: 400 })
  }

  if (action !== "truncate" && action !== "pair")
    return NextResponse.json({ error: "Invalid message action" }, { status: 400 })

  const updated =
    action === "truncate" ? truncateThreadFromMessage(id, messageId) : deleteMessagePair(id, messageId)

  if (!updated) {
    return NextResponse.json({ error: "Thread or message not found" }, { status: 404 })
  }
  return NextResponse.json(updated)
}
