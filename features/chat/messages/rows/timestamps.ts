import { format, isToday, isYesterday } from "date-fns"
export function formatDayAwareTimestamp(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  if (isToday(date)) return format(date, "HH:mm")
  if (isYesterday(date)) return `Yesterday, ${format(date, "HH:mm")}`
  return format(date, "MMM d, HH:mm")
}

export function formatFullTimestampTooltip(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  return format(date, "EEE, MMM d, yyyy 'at' HH:mm:ss")
}
