import type { AssistantMessage, AssistantMessageEvent } from "./types"
export class EventStream<T, R = T> implements AsyncIterable<T> {
  private queue: T[] = []
  private waiting: ((item: IteratorResult<T>) => void)[] = []
  private closed = false
  private final = Promise.withResolvers<R>()
  constructor(
    private isComplete: (event: T) => boolean,
    private extract: (event: T) => R
  ) {}
  push(event: T) {
    if (this.closed) return
    const waiter = this.waiting.shift()
    if (waiter) waiter({ done: false, value: event })
    else this.queue.push(event)
    if (this.isComplete(event)) this.end(this.extract(event))
  }
  end(result?: R) {
    if (this.closed) return
    this.closed = true
    if (arguments.length) this.final.resolve(result as R)
    for (const resolve of this.waiting.splice(0)) resolve({ done: true, value: undefined })
  }
  result() {
    return this.final.promise
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: async () => {
        if (this.queue.length) return { done: false, value: this.queue.shift()! }
        if (this.closed) return { done: true, value: undefined }
        return new Promise<IteratorResult<T>>((resolve) => this.waiting.push(resolve))
      },
    }
  }
}
export class AssistantMessageEventStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
  constructor() {
    super(
      (event) => event.type === "done" || event.type === "error",
      (event) =>
        event.type === "done" ? event.message : event.type === "error" ? event.error : event.partial
    )
  }
}
