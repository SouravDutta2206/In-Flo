import type {
  ClarificationOption,
  ClarificationQuestion,
  ClarificationQuestionInput,
} from "@/shared/contracts/chat/messages"

export function normalizeClarificationQuestions(
  raw: readonly ClarificationQuestionInput[] | undefined | null
): ClarificationQuestion[] {
  if (!raw || !Array.isArray(raw)) return []
  const questions: readonly ClarificationQuestionInput[] = raw
  const out: ClarificationQuestion[] = []
  for (let i = 0; i < questions.length; i++) {
    const item = questions[i]
    if (typeof item === "string") {
      const q = item.trim()
      if (!q) continue
      out.push({
        id: `q-${i + 1}`,
        question: q,
        options: [],
        multiSelect: false,
        allowCustom: true,
      })
    } else if (item && typeof item === "object" && typeof item.question === "string") {
      const q = item.question.trim()
      if (!q) continue
      const rawOpts: unknown[] = Array.isArray(item.options) ? item.options : []
      const options: ClarificationOption[] = rawOpts
        .map((opt: unknown): ClarificationOption | null => {
          if (typeof opt === "string") {
            const label = opt.trim()
            return label ? { label, value: label } : null
          }
          if (
            opt &&
            typeof opt === "object" &&
            "label" in opt &&
            typeof (opt as { label: unknown }).label === "string"
          ) {
            const rec = opt as { label: string; value?: unknown; description?: unknown }
            const label = rec.label.trim()
            if (!label) return null
            return {
              label,
              value: typeof rec.value === "string" && rec.value.trim() ? rec.value.trim() : label,
              description:
                typeof rec.description === "string" && rec.description.trim()
                  ? rec.description.trim()
                  : undefined,
            }
          }
          return null
        })
        .filter((o: ClarificationOption | null): o is ClarificationOption => Boolean(o))

      out.push({
        id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `q-${i + 1}`,
        header: typeof item.header === "string" && item.header.trim() ? item.header.trim() : undefined,
        question: q,
        options,
        multiSelect: Boolean(item.multiSelect),
        allowCustom: item.allowCustom !== false,
      })
    }
  }
  return out
}
