import path from "node:path"

export const DATA_DIR = process.env.INFLO_DATA_DIR
  ? path.resolve(process.env.INFLO_DATA_DIR)
  : path.join(process.cwd(), "data")
export const DB_PATH = path.join(DATA_DIR, "inflo.db")

export const getDataDir = (): string => DATA_DIR

export function getDefaultWorkspaceFallback(): string {
  return process.env.INFLO_DEFAULT_WORKSPACE
    ? path.resolve(process.env.INFLO_DEFAULT_WORKSPACE)
    : process.cwd()
}
