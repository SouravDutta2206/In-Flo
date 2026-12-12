import assert from "node:assert/strict"
import test from "node:test"
import { RunEventBus, type LiveRun, type BufferedRunEvent } from "../run-event-bus"

function fixture() {
  const bus = new RunEventBus()
  const run = {
    threadId: "t",
    runId: "r",
    events: [],
    nextSeq: 1,
    subscribers: new Set(),
    startupPhase: null,
  } as unknown as LiveRun
  bus.registerRun(run)
  return { bus, run }
}

test("an explicit stream request never falls back to another run", () => {
  const { bus, run } = fixture()
  assert.equal(bus.getLiveRun("t"), run)
  assert.equal(bus.getLiveRun("t", "r"), run)
  assert.equal(bus.getLiveRun("t", "expired"), null)
  assert.equal(bus.getLiveRun("other", "r"), null)
})

for (const type of ["text_delta", "thinking_delta"] as const) {
  test(type + " replay resumes inside a merged chunk without repeating delivered text", () => {
    const { bus, run } = fixture()
    const live: BufferedRunEvent[] = []
    const stop = bus.subscribeRunEvents(run, 0, (entry) => live.push(entry))
    const chunks = ["first", "🎉", "third"]
    for (const delta of chunks) bus.pushEvent(run, { type, delta })
    stop()
    assert.deepEqual(
      live.map((e) => e.event),
      chunks.map((delta) => ({ type, delta }))
    )
    assert.equal(run.events.length, 1)
    for (let cursor = 0; cursor <= chunks.length; cursor++) {
      const replay: BufferedRunEvent[] = []
      bus.subscribeRunEvents(run, cursor, (entry) => replay.push(entry))()
      assert.deepEqual(
        replay,
        cursor === chunks.length ? [] : [{ seq: 3, event: { type, delta: chunks.slice(cursor).join("") } }]
      )
    }
  })
}
