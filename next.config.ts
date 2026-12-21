import type { NextConfig } from "next"

const nextConfig: NextConfig = {
  output: "standalone",
  experimental: {
    optimizePackageImports: [
      "@tiptap/core",
      "@tiptap/react",
      "@dnd-kit/core",
      "@dnd-kit/sortable",
      "@dnd-kit/modifiers",
      "@dnd-kit/utilities",
    ],
  },
  outputFileTracingExcludes: {
    "/*": [
      "./data/**",
      "./dist-standalone/**",
      "./dist-electron/**",
      "./release/**",
      "./server/web/.venv/**",
      "./test-results/**",
      "./playwright-report/**",
    ],
  },
  outputFileTracingIncludes: {
    "/api/**": ["./server/web/ddgs_search.py", "./server/agent/acp/inflo-mcp-stdio.mjs"],
  },
  images: {
    unoptimized: true,
  },
  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.resolve = config.resolve || {}
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        path: false,
        crypto: false,
      }
    }
    return config
  },
  serverExternalPackages: [
    "@agentclientprotocol/sdk",
    "@betteroffice/pptx",
    "@betteroffice/xlsx",
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-schema",
    "@huggingface/transformers",
    "@llamaindex/liteparse",
    "onnxruntime-node",
    "sharp",
    "unpdf",
    "fast-glob",
  ],
}

export default nextConfig
