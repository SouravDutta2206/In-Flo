import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import lockfile from "proper-lockfile"
import { getDataDir } from "@/server/db"

const ENVELOPE_PREFIX = Buffer.from("v1:", "utf-8")
const IV_BYTES = 12
const TAG_BYTES = 16

const globalForSecrets = globalThis as unknown as {
  __infloMasterKey?: Buffer | null
  __infloMasterKeyLoaded?: boolean
  __infloSecretMutexes?: Map<string, Promise<void>>
}

function getMasterKey(): Buffer | null {
  if (!globalForSecrets.__infloMasterKeyLoaded) {
    globalForSecrets.__infloMasterKeyLoaded = true
    const raw = process.env.INFLO_SECRET_KEY?.trim()
    // Immediately scrub from process.env so spawned child processes NEVER inherit it
    if (process.env.INFLO_SECRET_KEY !== undefined) {
      delete process.env.INFLO_SECRET_KEY
    }
    if (raw) {
      try {
        const buf = Buffer.from(raw, "base64")
        if (buf.length === 32) {
          globalForSecrets.__infloMasterKey = buf
        } else {
          globalForSecrets.__infloMasterKey = crypto.createHash("sha256").update(buf).digest()
        }
      } catch {
        globalForSecrets.__infloMasterKey = null
      }
    } else {
      globalForSecrets.__infloMasterKey = null
    }
  }
  return globalForSecrets.__infloMasterKey ?? null
}

export function getSecretsDir(): string {
  const dir = path.join(getDataDir(), "secrets")
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

function validateSecretName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    throw new Error("Invalid secret key name")
  }
  if (trimmed === "." || trimmed === ".." || trimmed.length > 160) {
    throw new Error("Invalid secret key name")
  }
  return trimmed
}

function secretFilePath(name: string): string {
  const safe = validateSecretName(name)
  return path.join(getSecretsDir(), `${safe}.bin`)
}

export function providerAuthSecretKey(driver: string, bindingId: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(`${driver.length}:${driver}${bindingId}`)
    .digest("hex")
  return `provider-auth-${digest}`
}

export function agentEnvSecretKey(agentId: string, varName: string): string {
  const normalizedVar = process.platform === "win32" ? varName.toUpperCase() : varName
  const digest = crypto
    .createHash("sha256")
    .update(`${agentId}\0${normalizedVar}`)
    .digest("hex")
  return `agent-env-${digest}`
}

function encryptPayload(plaintext: string): Buffer {
  const key = getMasterKey()
  const raw = Buffer.from(plaintext, "utf-8")
  if (!key) return raw
  const iv = crypto.randomBytes(IV_BYTES)
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv)
  const ciphertext = Buffer.concat([cipher.update(raw), cipher.final()])
  const authTag = cipher.getAuthTag()
  return Buffer.concat([ENVELOPE_PREFIX, iv, authTag, ciphertext])
}

function decryptPayload(buf: Buffer): string | null {
  if (buf.length === 0) return null
  if (buf.subarray(0, ENVELOPE_PREFIX.length).equals(ENVELOPE_PREFIX)) {
    const key = getMasterKey()
    if (!key) {
      // Encrypted under Electron safeStorage but running in unsealed web/dev mode
      return null
    }
    const minLen = ENVELOPE_PREFIX.length + IV_BYTES + TAG_BYTES
    if (buf.length < minLen) return null
    const iv = buf.subarray(ENVELOPE_PREFIX.length, ENVELOPE_PREFIX.length + IV_BYTES)
    const authTag = buf.subarray(
      ENVELOPE_PREFIX.length + IV_BYTES,
      ENVELOPE_PREFIX.length + IV_BYTES + TAG_BYTES
    )
    const ciphertext = buf.subarray(minLen)
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv)
      decipher.setAuthTag(authTag)
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
      return plain.toString("utf-8")
    } catch {
      return null
    }
  }
  return buf.toString("utf-8")
}

async function withInProcessMutex<T>(name: string, task: () => Promise<T>): Promise<T> {
  const map = (globalForSecrets.__infloSecretMutexes ??= new Map())
  const prev = map.get(name) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((r) => {
    release = r
  })
  const chained = prev.then(() => next)
  map.set(name, chained)
  await prev
  try {
    return await task()
  } finally {
    release()
    if (map.get(name) === chained) {
      map.delete(name)
    }
  }
}

export function getSecretSync(name: string): string | null {
  const filePath = secretFilePath(name)
  try {
    if (!fs.existsSync(filePath)) return null
    const buf = fs.readFileSync(filePath)
    if (buf.length === 0) return null
    return decryptPayload(buf)
  } catch {
    return null
  }
}

export function hasSecretSync(name: string): boolean {
  const val = getSecretSync(name)
  return val !== null && val.length > 0
}

export function setSecretSync(name: string, value: string): void {
  const filePath = secretFilePath(name)
  const payload = encryptPayload(value)
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`
  const fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)
  try {
    fs.writeSync(fd, payload)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try {
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // ignore
    }
    throw err
  }
}

export function deleteSecretSync(name: string): void {
  const filePath = secretFilePath(name)
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath)
    }
  } catch {
    // ignore
  }
}

export async function withSecretLock<T>(name: string, task: () => Promise<T>): Promise<T> {
  const safe = validateSecretName(name)
  return withInProcessMutex(safe, async () => {
    const lockTarget = path.join(getSecretsDir(), `${safe}.locktarget`)
    if (!fs.existsSync(lockTarget)) {
      try {
        fs.writeFileSync(lockTarget, "", { flag: "wx", mode: 0o600 })
      } catch {
        // already exists
      }
    }
    let releaseLock: (() => Promise<void>) | null = null
    try {
      releaseLock = await lockfile.lock(lockTarget, {
        stale: 120_000,
        update: 10_000,
        retries: {
          retries: 40,
          minTimeout: 250,
          maxTimeout: 500,
        },
      })
      return await task()
    } finally {
      if (releaseLock) {
        await releaseLock().catch(() => {})
      }
    }
  })
}

export function getSecretJson<T>(name: string): T | null {
  const raw = getSecretSync(name)
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

export function setSecretJson(name: string, value: unknown): void {
  setSecretSync(name, JSON.stringify(value))
}

export function getAgentSecretEnvValue(agentId: string, varName: string): string | null {
  return getSecretSync(agentEnvSecretKey(agentId, varName))
}

export function setAgentSecretEnvValue(
  agentId: string,
  varName: string,
  value: string | null
): void {
  const key = agentEnvSecretKey(agentId, varName)
  if (value === null || value === "") {
    deleteSecretSync(key)
  } else {
    setSecretSync(key, value)
  }
}
