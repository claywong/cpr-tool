/** 套餐类型选项与购买信息的显示格式。 */
export const PLAN_OPTIONS = ['team', '5xteam', '10xteam', 'plus', 'pro100', 'pro200', 'pro500'].map((v) => ({ label: v, value: v }))

/** 快捷设置理论过期时间：从当前时刻起加若干月。 */
export const EXPIRY_PRESETS = [
  { label: '+1 个月', months: 1 },
  { label: '+3 个月', months: 3 },
  { label: '+12 个月', months: 12 },
]

export function addMonths(from: number, months: number): number {
  const d = new Date(from)
  d.setMonth(d.getMonth() + months)
  return d.getTime()
}

const pad = (n: number) => String(n).padStart(2, '0')

/** 本地时间，精确到分：2026-12-15 18:30。 */
export function formatDateTime(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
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
