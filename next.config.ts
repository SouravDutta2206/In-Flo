import type { NextConfig } from "next"

const nextConfig: NextConfig = {
  output: "standalone",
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
  serverExternalPackages: [
    "@agentclientprotocol/sdk",
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-schema",
    "@huggingface/transformers",
    "onnxruntime-node",
    "proper-lockfile",
    "sharp",
    "unpdf",
    "fast-glob",
  ],
}

export default nextConfig
