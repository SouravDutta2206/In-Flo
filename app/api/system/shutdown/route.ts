import { NextResponse } from "next/server"
import { ensureAgentRuntimeInitialized } from "@/server/agent/bootstrap"
import { getRunManager } from "@/server/agent/run-manager"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function POST() {
  ensureAgentRuntimeInitialized()
  await getRunManager().shutdownAll()
  return NextResponse.json({ status: "shutdown_complete" })
}
