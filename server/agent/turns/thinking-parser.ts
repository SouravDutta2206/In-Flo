export class ThinkTagSplitter {
  private inThink = false
  private pending = ""

  push(chunk: string): { text: string; thinking: string } {
    this.pending += chunk
    let text = "",
      thinking = ""
    while (this.pending.length > 0) {
      const tag = this.inThink ? "</think>" : "<think>"
      const idx = this.pending.indexOf(tag)
      if (idx !== -1) {
        if (this.inThink) thinking += this.pending.slice(0, idx)
        else text += this.pending.slice(0, idx)
        this.pending = this.pending.slice(idx + tag.length)
        this.inThink = !this.inThink
      } else {
        const lastLt = this.pending.lastIndexOf("<")
        const hold = lastLt !== -1 && this.pending.length - lastLt < tag.length ? lastLt : this.pending.length
        if (this.inThink) thinking += this.pending.slice(0, hold)
        else text += this.pending.slice(0, hold)
        this.pending = this.pending.slice(hold)
        if (this.pending.length > 0) break
      }
    }
    return { text, thinking }
  }

  flush(): { text: string; thinking: string } {
    const rest = this.pending
    this.pending = ""
    return this.inThink ? { text: "", thinking: rest } : { text: rest, thinking: "" }
  }

  reset(): void {
    this.inThink = false
    this.pending = ""
  }
}
