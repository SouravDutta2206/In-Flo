import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { getDataDir } from "@/server/db"

const ENVELOPE_PREFIX = Buffer.from("v1:", "utf-8")
const IV_BYTES = 12
const TAG_BYTES = 16

const globalForSecrets = globalThis as unknown as {
  __infloMasterKey?: Buffer | null
  __infloMasterKeyLoaded?: boolean
}

function getMasterKey(): Buffer | null {
  if (!globalForSecrets.__infloMasterKeyLoaded) {
    globalForSecrets.__infloMasterKeyLoaded = true
    const raw = process.env.INFLO_SECRET_KEY?.trim()
    if (process.env.INFLO_SECRET_KEY !== undefined) delete process.env.INFLO_SECRET_KEY
    if (raw) {
      try {
        const buf = Buffer.from(raw, "base64")
        globalForSecrets.__infloMasterKey =
          buf.length === 32 ? buf : crypto.createHash("sha256").update(buf).digest()
      } catch {
        globalForSecrets.__infloMasterKey = null
      }
    } else {
      globalForSecrets.__infloMasterKey = null
    }
  }
  return globalForSecrets.__infloMasterKey ?? null
}

let ensuredSecretsDir: string | null = null

export function getSecretsDir(): string {
  const dir = path.join(getDataDir(), "secrets")
  if (ensuredSecretsDir !== dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    ensuredSecretsDir = dir
  }
  return dir
}

function secretFilePath(name: string): string {
  const trimmed = name.trim()
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.length > 160 || /[/\\\0]/.test(trimmed)) {
    throw new Error("Invalid secret key name")
  }
  return path.join(getSecretsDir(), `${trimmed}.bin`)
}

export function agentEnvSecretKey(agentId: string, varName: string): string {
  const normalizedVar = process.platform === "win32" ? varName.toUpperCase() : varName
  return `agent-env-${crypto.createHash("sha256").update(`${agentId}\0${normalizedVar}`).digest("hex")}`
}

function encryptPayload(plaintext: string): Buffer {
  const key = getMasterKey()
  const raw = Buffer.from(plaintext, "utf-8")
  if (!key) return raw
  const iv = crypto.randomBytes(IV_BYTES)
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv)
  const encrypted = cipher.update(raw)
  const final = cipher.final()
  return Buffer.concat([ENVELOPE_PREFIX, iv, cipher.getAuthTag(), encrypted, final])
}

function decryptPayload(buf: Buffer): string | null {
  if (buf.length === 0) return null
  if (!buf.subarray(0, ENVELOPE_PREFIX.length).equals(ENVELOPE_PREFIX)) return buf.toString("utf-8")
  const key = getMasterKey()
  const minLen = ENVELOPE_PREFIX.length + IV_BYTES + TAG_BYTES
  if (!key || buf.length < minLen) return null
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      buf.subarray(ENVELOPE_PREFIX.length, ENVELOPE_PREFIX.length + IV_BYTES)
    )
    decipher.setAuthTag(buf.subarray(ENVELOPE_PREFIX.length + IV_BYTES, minLen))
    return Buffer.concat([decipher.update(buf.subarray(minLen)), decipher.final()]).toString("utf-8")
  } catch {
    return null
  }
}

export function getSecretSync(name: string): string | null {
  const filePath = secretFilePath(name)
  try {
    const buf = fs.readFileSync(filePath)
    return buf.length > 0 ? decryptPayload(buf) : null
  } catch {
    return null
  }
}

export function setSecretSync(name: string, value: string): void {
  const filePath = secretFilePath(name)
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`
  const payload = encryptPayload(value)
  try {
    fs.writeFileSync(tmpPath, payload, { flag: "wx", mode: 0o600, flush: true })
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      /* ignore */
    }
    throw err
  }
}

export function deleteSecretSync(name: string): void {
  const filePath = secretFilePath(name)
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    /* ignore */
  }
}

export const getAgentSecretEnvValue = (agentId: string, varName: string): string | null =>
  getSecretSync(agentEnvSecretKey(agentId, varName))

export function setAgentSecretEnvValue(agentId: string, varName: string, value: string | null): void {
  const key = agentEnvSecretKey(agentId, varName)
  if (!value) deleteSecretSync(key)
  else setSecretSync(key, value)
}
