export function isActiveRunStatus(status?: string): boolean {
  return status === "starting" || status === "running" || status === "waiting_input"
}
