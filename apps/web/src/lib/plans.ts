/** 套餐类型选项与购买信息的显示格式。 */
export const PLAN_OPTIONS = ['team', '5xteam', '10xteam', 'plus', 'pro100', 'pro200', 'pro500'].map((v) => ({ label: v, value: v }))

/** 快捷设置理论过期时间：今天或明天的整点。 */
export const EXPIRY_HOUR_PRESETS = [
  { label: '今天 14 点', dayOffset: 0, hour: 14 },
  { label: '今天 18 点', dayOffset: 0, hour: 18 },
  { label: '明天 8 点', dayOffset: 1, hour: 8 },
]

/** 快捷设置理论过期时间：从当前时刻起加若干天，取整到小时。 */
export const EXPIRY_DAY_PRESETS = [1, 7, 10, 20].map((days) => ({ label: `+${days} 天`, days }))

/** 今天或明天的整点：dayOffset 为 0 是今天，1 是明天。 */
export function atHour(dayOffset: number, hour: number, from = Date.now()): number {
  const d = new Date(from)
  d.setDate(d.getDate() + dayOffset)
  d.setHours(hour, 0, 0, 0)
  return d.getTime()
}

export function addDays(from: number, days: number): number {
  const d = new Date(from)
  d.setDate(d.getDate() + days)
  d.setMinutes(0, 0, 0)
  return d.getTime()
}

const pad = (n: number) => String(n).padStart(2, '0')

/** 本地时间，精确到小时：2026-12-15 18:00。 */
export function formatDateTime(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:00`
}

/** 距过期的毫秒数换算成文字：已过期、剩 N 天、剩 N 小时。 */
export function remainingText(iso: string, nowMs = Date.now()): { text: string; level: 'expired' | 'soon' | 'ok' } {
  const diff = new Date(iso).getTime() - nowMs
  if (diff <= 0) return { text: '已过期', level: 'expired' }
  const hours = Math.floor(diff / 3_600_000)
  if (hours < 24) return { text: `剩 ${hours} 小时`, level: 'soon' }
  const days = Math.floor(hours / 24)
  return { text: `剩 ${days} 天`, level: days <= 7 ? 'soon' : 'ok' }
}

/** 分转元，保留两位小数。 */
export const formatPrice = (cents: number): string => `¥${(cents / 100).toFixed(2)}`
