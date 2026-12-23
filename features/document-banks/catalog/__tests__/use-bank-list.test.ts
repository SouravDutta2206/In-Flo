import test from "node:test"
import assert from "node:assert/strict"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import type { DocumentBank } from "@/shared/contracts/documents"
import { fetchBankCatalog, invalidateBankCatalogCache } from "../use-bank-list"

function makeBank(id: string, name: string): DocumentBank {
  return {
    id,
    name,
    files: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }
}

test("fetchBankCatalog deduplicates concurrent and repeated calls within the same refresh tick", async () => {
  invalidateBankCatalogCache()
  const originalFetch = globalThis.fetch
  let calls = 0
  let releaseFetch!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseFetch = resolve
  })

  globalThis.fetch = (async () => {
    calls += 1
    await gate
    return new Response(JSON.stringify({ banks: [makeBank("b1", "Docs")] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }) as typeof fetch

  try {
    const p1 = fetchBankCatalog()
    const p2 = fetchBankCatalog()
    releaseFetch()
    const [first, second] = await Promise.all([p1, p2])
    const third = await fetchBankCatalog()

    assert.equal(calls, 1)
    assert.deepEqual(first, [makeBank("b1", "Docs")])
    assert.deepEqual(second, first)
    assert.deepEqual(third, first)

    useRightPanelStore.getState().bumpBanksRefreshTick()
    const afterRefresh = await fetchBankCatalog()
    assert.equal(calls, 2)
    assert.deepEqual(afterRefresh, [makeBank("b1", "Docs")])
  } finally {
    globalThis.fetch = originalFetch
    invalidateBankCatalogCache()
  }
})

test("fetchBankCatalog does not cache failed responses", async () => {
  invalidateBankCatalogCache()
  const originalFetch = globalThis.fetch
  let calls = 0

  globalThis.fetch = (async () => {
    calls += 1
    if (calls === 1) return new Response("boom", { status: 500 })
    return new Response(JSON.stringify({ banks: [makeBank("b2", "Recovered")] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }) as typeof fetch

  try {
    await assert.rejects(() => fetchBankCatalog(), /Failed to load document banks/)
    const recovered = await fetchBankCatalog()
    assert.equal(calls, 2)
    assert.deepEqual(recovered, [makeBank("b2", "Recovered")])
  } finally {
    globalThis.fetch = originalFetch
    invalidateBankCatalogCache()
  }
})
