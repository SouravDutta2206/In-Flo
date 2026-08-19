import type { NextConfig } from "next"

const nextConfig: NextConfig = {
  output: "standalone",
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
