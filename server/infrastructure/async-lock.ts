export class KeyedMutex {
  private readonly chains = new Map<string, Promise<void>>()

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve()
    const next = prev.then(
      () => fn(),
      () => fn()
    )
    const tail = next.then(
      () => undefined,
      () => undefined
    )
    this.chains.set(key, tail)
    try {
      return await next
    } finally {
      if (this.chains.get(key) === tail) this.chains.delete(key)
    }
  }
}

export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  if (items.length === 0) return results
  let next = 0
  const workers = Math.max(1, Math.min(Math.floor(limit) || 1, items.length))
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < items.length) {
        const idx = next++
        results[idx] = await fn(items[idx], idx)
      }
    })
  )
  return results
}
