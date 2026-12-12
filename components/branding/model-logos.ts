import type { LogoProvider } from "@/shared/contracts/models"

const BUILTIN_MODEL_LOGOS: ReadonlyArray<{ match: RegExp; path: string }> = [
  { match: /claude|anthropic/i, path: "/anthropic.svg" },
  { match: /gemini/i, path: "/gemini.svg" },
  { match: /gemma/i, path: "/gemma.svg" },
  { match: /deepseek/i, path: "/deepseek.svg" },
  { match: /qwen|qwq/i, path: "/qwen.svg" },
  { match: /llama|\bmeta\b/i, path: "/meta.svg" },
  { match: /mistral|mixtral|codestral|pixtral|ministral/i, path: "/mistral.svg" },
  { match: /\bminimax/i, path: "/minimax.svg" },
  { match: /\bgrok|\bx-ai\b|\bxai\b/i, path: "/grok.svg" },
  { match: /kimi|moonshot/i, path: "/moonshot.svg" },
  { match: /\bphi[-_\s]?\d|microsoft/i, path: "/microsoft.svg" },
  { match: /google/i, path: "/google.svg" },
  { match: /\bgpt|\bo[134]-|\bchatgpt|\bopenai\b/i, path: "/openai.svg" },
  { match: /\bopencode\b/i, path: "/opencode.svg" },
]

export function resolveModelLogoPath(
  name?: string | null,
  provider?: string | null,
  logoMap: LogoProvider[] = []
): string | null {
  const lowerName = (name ?? "").toLowerCase()
  const lowerProvider = (provider ?? "").toLowerCase()

  if (lowerName) {
    for (const lp of logoMap) {
      if (lowerName.includes(lp.name.toLowerCase())) {
        const raw = lp.path.startsWith("public/") ? lp.path.substring("public/".length) : lp.path
        return raw.startsWith("/") ? raw : `/${raw}`
      }
    }

    for (const entry of BUILTIN_MODEL_LOGOS) {
      if (entry.match.test(lowerName)) {
        return entry.path
      }
    }
  }

  return resolveProviderLogoPath(lowerProvider)
}

export function resolveProviderLogoPath(provider?: string | null): string | null {
  const lower = (provider ?? "").toLowerCase()
  if (!lower) return null
  if (lower.includes("antigravity")) return "/gemini.svg"
  if (lower.includes("codex")) return "/openai.svg"
  if (lower.includes("claude")) return "/anthropic.svg"
  if (lower.includes("opencode")) return "/opencode.svg"
  if (lower.includes("gemini")) return "/gemini.svg"
  if (lower.includes("google")) return "/google.svg"
  if (lower.includes("ollama")) return "/ollama.svg"
  if (lower.includes("huggingface")) return "/huggingface.svg"
  if (lower.includes("openrouter")) return "/openrouter.svg"
  if (lower.includes("groq")) return "/groq.svg"
  if (lower.includes("minimax")) return "/minimax.svg"
  if (lower.includes("nvidia")) return "/nvidia.svg"
  if (lower === "xai" || lower === "x-ai" || /\bgrok/.test(lower)) return "/grok.svg"
  if (lower.includes("anthropic")) return "/anthropic.svg"
  if (lower.includes("openai")) return "/openai.svg"
  return null
}
