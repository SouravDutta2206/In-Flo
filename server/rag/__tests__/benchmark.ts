import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Each row has one correct file, an exact lookup, a phrase, a factual question,
// a paraphrase and a query that shares vocabulary with other files.
const fixtures = [
  [
    "ERR_42",
    "Session refresh failed. Rotate the expired login credential after 30 days.",
    "expired login credential",
    "How long is a login credential valid?",
    "How can I regain access when my password expires?",
    "When to rotate credentials?",
  ],
  [
    "ERR_420",
    "Session refresh succeeded. Audit logs expire after 90 days.",
    "audit logs",
    "How long until audit logs expire?",
    "How long do we keep records of user activity?",
    "What follows a successful session refresh?",
  ],
  [
    "POL-4.2",
    "Early termination requires 30 days of written notice except for fraud.",
    "early termination",
    "What is the fraud exception?",
    "How soon must I inform someone before ending the contract?",
    "When is written notice required?",
  ],
  [
    "POL-4.3",
    "Automatic renewal extends the contract for one year unless cancelled in writing.",
    "automatic renewal",
    "How long is the renewal period?",
    "Will the agreement continue by itself?",
    "What extends the contract?",
  ],
  [
    "DB_LOCK",
    "Concurrent database writes are retried with exponential backoff.",
    "exponential backoff",
    "What happens to concurrent writes?",
    "How do we handle simultaneous updates to storage?",
    "What gets retried with backoff?",
  ],
  [
    "DB_BACKUP",
    "Database snapshots are copied to cold storage every midnight.",
    "cold storage",
    "When are snapshots copied?",
    "How often is a spare copy of our data saved?",
    "Where are database backups stored?",
  ],
  [
    "NET_TIMEOUT",
    "Network requests fail after 20 seconds without a response.",
    "network requests",
    "What happens after 20 seconds?",
    "How long does the client wait for a reply?",
    "What causes a request to fail?",
  ],
  [
    "NET_RETRY",
    "Clients retry failed requests three times with random jitter.",
    "random jitter",
    "How many times do clients retry?",
    "How often will the client try again?",
    "How are failed requests retried?",
  ],
  [
    "TKT-91",
    "Refunds are processed within five working days after the product is returned.",
    "working days",
    "When are refunds processed?",
    "When will I get my money back?",
    "What happens after a product return?",
  ],
  [
    "TKT-19",
    "Defective product replacements ship in two business days.",
    "product replacements",
    "How fast does a replacement ship?",
    "When should the new item arrive if the original is broken?",
    "What happens with defective products?",
  ],
]

test("retrieval quality on 50 labeled single-passage queries", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-bench-"))
  const cache = path.resolve(process.env.INFLO_DATA_DIR || "data", "model-cache")
  process.env.INFLO_DATA_DIR = dir
  process.env.INFLO_EMBED_DEVICE = "cpu"
  const dense = process.env.INFLO_EMBED_OFFLINE !== "1"
  const { getDb, createDocumentBank } = await import("@/server/db")
  t.after(() => {
    getDb().close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  if (dense) {
    const { env } = await import("@huggingface/transformers")
    env.allowRemoteModels = false
    fs.cpSync(path.join(cache, "Xenova"), path.join(dir, "model-cache/Xenova"), { recursive: true })
  }
  const { indexFileIntoBank, queryDocuments } = await import("@/server/rag/documents")
  const { embedQuery } = await import("@/server/rag/embeddings/embeddings")
  if (dense) assert.ok(await embedQuery("warmup"), "Expected cached MiniLM model")
  const bank = createDocumentBank("Benchmark")
  for (const [i, [code, body]] of fixtures.entries()) {
    await indexFileIntoBank(bank.id, i + ".txt", Buffer.from(code + " " + body))
  }
  const ranks: number[] = [],
    times: number[] = []
  let returned = 0,
    chars = 0
  for (const [i, [code, , phrase, ...questions]] of fixtures.entries()) {
    for (const query of [code, '"' + phrase + '"', ...questions]) {
      const start = performance.now()
      const results = await queryDocuments({ bankIds: [bank.id], query, topK: 5, tokenBudget: 1000 })
      times.push(performance.now() - start)
      const rank =
        results.findIndex((r) => r.filename === i + ".txt" && r.page === 1 && r.content.includes(code)) + 1
      if (rank !== 1) t.diagnostic(query + " → " + (rank || "miss"))
      ranks.push(rank)
      returned += results.length
      chars += results.reduce((sum, r) => sum + r.content.length, 0)
    }
  }
  const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length
  const found = ranks.filter(Boolean).length
  t.diagnostic(
    JSON.stringify({
      dense,
      recallAt5: found / ranks.length,
      mrr: mean(ranks.map((r) => (r ? 1 / r : 0))),
      ndcgAt5: mean(ranks.map((r) => (r ? 1 / Math.log2(1 + r) : 0))),
      precision: found / returned,
      meanMs: mean(times),
      meanPassageChars: chars / ranks.length,
    })
  )
  assert.ok(found >= (dense ? 48 : 40))
  if (dense) {
    // Simulate an upgrade from an unknown embedding space. The first read
    // stays lexical, then the replacement vectors become available atomically.
    const { MODEL_ID } = await import("@/server/rag/embeddings/embeddings")
    const { scheduleIndexRefresh } = await import("@/server/rag/ingestion/indexing")
    const db = getDb()
    const file = db.prepare("SELECT id FROM document_files WHERE name='8.txt'").get() as { id: string }
    db.prepare("UPDATE document_files SET embedding_model='legacy' WHERE id=?").run(file.id)
    const query = { bankIds: [bank.id], query: "When will I get my money back?" }
    assert.ok((await queryDocuments(query)).every((hit) => hit.fileId !== file.id))
    await scheduleIndexRefresh(file.id)
    assert.equal(
      db.prepare("SELECT embedding_model FROM document_files WHERE id=?").get(file.id)?.embedding_model,
      MODEL_ID
    )
    assert.equal((await queryDocuments(query))[0].fileId, file.id)
    assert.equal((await embedQuery("測試 ".repeat(600)))?.length, 384)
  }
})
