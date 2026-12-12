export function getProviderDisplayName(
  provider: string,
  customLabels?: Readonly<Record<string, string>>
): string {
  if (customLabels && customLabels[provider]) {
    return customLabels[provider]
  }
  const mapping: Record<string, string> = {
    ollama: "Ollama",
    gemini: "Google Gemini",
    groq: "Groq",
    nvidia: "NVIDIA NIM",
    openrouter: "OpenRouter",
    anthropic: "Anthropic",
    openai: "OpenAI",
    huggingface: "HuggingFace",
    "acp:antigravity": "Antigravity",
    "acp:codex": "Codex",
    "acp:claude": "Claude Code",
    "acp:opencode": "OpenCode",
  }
  const lower = provider.toLowerCase()
  if (mapping[lower]) return mapping[lower]
  if (lower.startsWith("acp:")) {
    const bare = provider.slice(4)
    return bare.charAt(0).toUpperCase() + bare.slice(1)
  }
  return provider.charAt(0).toUpperCase() + provider.slice(1)
}
