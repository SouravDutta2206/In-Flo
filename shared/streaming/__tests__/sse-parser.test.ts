import test from "node:test"
import assert from "node:assert/strict"
import { streamSSE } from "../sse-parser"

test("streaming survives split UTF-8 characters, invalid JSON and missing final newline", async () => {
  const bytes = new TextEncoder().encode('data: "café"\r\ndata: bad\ndata: [DONE]\ndata: "end"')
  const response = new Response(
    new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    })
  )
  const values: string[] = []
  await streamSSE<string>(response, (event) => values.push(event))
  assert.deepEqual(values, ["café", "end"])
  assert.equal(response.body?.locked, false)
})
test("consumer errors are surfaced and the stream is released", async () => {
  const response = new Response("data: {}\n")
  await assert.rejects(
    streamSSE(response, () => {
      throw new Error("render failed")
    }),
    /render failed/
  )
  assert.equal(response.body?.locked, false)
})
