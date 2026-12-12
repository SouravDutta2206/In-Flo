import { type HybridProviderFamily } from "@/shared/providers/provider-families"

export interface ApiProviderMeta {
  id: string
  label: string
  placeholder: string
  description: string
  supportsCustomModels?: boolean
  modelPlaceholder?: string
}

export const HYBRID_API_META: Record<HybridProviderFamily["apiProvider"], ApiProviderMeta> = {
  gemini: {
    id: "gemini",
    label: "Google Gemini",
    placeholder: "AIza...",
    description: "Shared across Gemini API models and Antigravity (ACP) in API-key mode.",
    supportsCustomModels: true,
    modelPlaceholder: "gemini-2.5-flash",
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    placeholder: "sk-...",
    description: "Shared across OpenAI API models and Codex (ACP) in API-key mode.",
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic",
    placeholder: "sk-ant-...",
    description: "Shared across Claude API models and Claude Code (ACP) in API-key mode.",
  },
}

export const STANDALONE_API_PROVIDERS: ApiProviderMeta[] = [
  {
    id: "openrouter",
    label: "OpenRouter",
    placeholder: "sk-or-v1-...",
    description: "Access hundreds of cloud models automatically via OpenRouter.",
  },
  {
    id: "groq",
    label: "Groq",
    placeholder: "gsk_...",
    description: "Ultra-fast inference with automatic model discovery.",
  },
  {
    id: "nvidia",
    label: "NVIDIA NIM",
    placeholder: "nvapi-...",
    description: "Nemotron, DeepSeek, Qwen, Mistral & Llama via build.nvidia.com.",
    supportsCustomModels: true,
    modelPlaceholder: "nvidia/nemotron-3-ultra-550b-a55b",
  },
  {
    id: "huggingface",
    label: "HuggingFace Inference",
    placeholder: "hf_...",
    description: "Use 'author/model-name' format (e.g. Qwen/Qwen2.5-Coder-32B-Instruct).",
    supportsCustomModels: true,
    modelPlaceholder: "author/model-name",
  },
  {
    id: "tavily",
    label: "Tavily (Web Search Fallback)",
    placeholder: "tvly-...",
    description: "Optional fallback search engine when DuckDuckGo is rate-limited.",
  },
]
