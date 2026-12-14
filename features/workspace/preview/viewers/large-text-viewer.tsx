"use client"
import { useEffect, useState, useRef } from "react"
import { ViewerError, ViewerLoading } from "../viewer-chrome"
export function LargeTextViewer({ src }: { src: string }) {
  const [count, setCount] = useState(0)
  const [start, setStart] = useState(0)
  const [page, setPage] = useState<{ start: number; lines: string[] }>()
  const [error, setError] = useState("")
  const worker = useRef<Worker | null>(null)
  const body = useRef<HTMLPreElement>(null)
  useEffect(() => {
    const instance = new Worker(new URL("../runtime/large-text.worker.ts", import.meta.url))
    worker.current = instance
    const timeout = setTimeout(() => {
      instance.terminate()
      setError("File loading timed out.")
    }, 30000)
    instance.onmessage = ({ data }) => {
      clearTimeout(timeout)
      if (data.error) setError(data.error)
      else if (data.count) setCount(data.count)
      else setPage(data)
    }
    instance.onerror = () => setError("Unable to load text.")
    instance.postMessage({ src })
    return () => {
      clearTimeout(timeout)
      instance.terminate()
    }
  }, [src])
  useEffect(() => {
    if (count) {
      worker.current?.postMessage({ start })
      body.current?.scrollTo(0, 0)
    }
  }, [start, count])
  if (error) return <ViewerError message={error} />
  if (!count) return <ViewerLoading />
  return (
    <>
      <div className="flex items-center justify-between border-b p-2 text-xs">
        <button disabled={!start} onClick={() => setStart(start - 100)}>
          Previous
        </button>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            const line = Number(new FormData(e.currentTarget).get("line"))
            setStart(Math.floor((line - 1) / 100) * 100)
          }}
        >
          Line{" "}
          <input
            aria-label="Go to line"
            key={start}
            name="line"
            required
            type="number"
            className="w-20 border bg-background"
            min={1}
            max={count}
            defaultValue={start + 1}
          />{" "}
          of {count}
        </form>
        <button disabled={start + 100 >= count} onClick={() => setStart(start + 100)}>
          Next
        </button>
      </div>
      <pre ref={body} className="min-h-0 flex-1 overflow-auto p-2 text-xs">
        {page?.start === start &&
          page.lines.map((line, i) => (
            <div key={i}>
              <span className="mr-3 select-none text-muted-foreground">{start + i + 1}</span>
              {line}
            </div>
          ))}
      </pre>
    </>
  )
}
