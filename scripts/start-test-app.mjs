import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-e2e-"))
process.env.INFLO_DATA_DIR = root
delete process.env.INFLO_ATTACHMENTS_DIR
process.env.INFLO_DEFAULT_WORKSPACE = root
process.env.PORT = "34271"
process.env.HOSTNAME = "127.0.0.1"
await import("../.next/standalone/server.js")
