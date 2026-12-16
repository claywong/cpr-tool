/**
 * 运维看板的格式化函数、状态等级与配色。
 * 配色取自 dataviz 参考调色板：系列色按固定顺序分配；状态色只表示状态，并且总是配文字。
 * @author wangzhong
 */
import type { BoardAccountState } from '../api/client'

export type Level = 'good' | 'warning' | 'critical' | 'none'

export const LEVEL_TEXT: Record<Level, string> = { good: '正常', warning: '注意', critical: '告警', none: '' }
export const LEVEL_TAG: Record<Level, 'success' | 'warning' | 'error' | 'default'> = {
  good: 'success', warning: 'warning', critical: 'error', none: 'default',
}
export const LEVEL_COLOR: Record<Level, string> = { good: '#0aac23', warning: '#fbb315', critical: '#dc3c3d', none: '#9c9c9c' }

/** 账号状态的显示文字与标签类型（文字总是显示，颜色不单独承载信息）。 */
export const ACCOUNT_STATE: Record<BoardAccountState, { text: string; type: 'success' | 'error' | 'warning' | 'default' }> = {
  available: { text: '可用', type: 'success' },
  error: { text: '错误', type: 'error' },
  rate_limited: { text: '限流', type: 'warning' },
  overloaded: { text: '过载', type: 'warning' },
  temp_unschedulable: { text: '临时不可调度', type: 'warning' },
  inactive: { text: '已停用', type: 'default' },
  paused: { text: '暂停调度', type: 'default' },
}

/** 并发负载的等级线（百分比）。sub2api 没有这项配置，由看板自定。 */
export const LOAD_WARNING_PCT = 70
export const LOAD_CRITICAL_PCT = 90
/** 健康分等级线，与 sub2api 自带运维页一致。 */
const HEALTH_WARNING = 90
const HEALTH_CRITICAL = 60

const SERIES_LIGHT = ['#257de0', '#f47230', '#00b894']
const SERIES_DARK = ['#338ced', '#e76624', '#00a888']
export const seriesColor = (slot: number, dark: boolean): string => (dark ? SERIES_DARK : SERIES_LIGHT)[slot % 3]

export function healthLevel(score: number | null | undefined): Level {
  if (score === null || score === undefined) return 'none'
  if (score < HEALTH_CRITICAL) return 'critical'
  return score < HEALTH_WARNING ? 'warning' : 'good'
}

/** 值高于上限为超限。缺少值或上限时不判断。 */
export function maxLevel(value: number | null | undefined, max: number | null | undefined): Level {
  if (value === null || value === undefined || max === null || max === undefined) return 'none'
  return value > max ? 'critical' : 'good'
}

/** 值低于下限为超限。缺少值或下限时不判断。 */
export function minLevel(value: number | null | undefined, min: number | null | undefined): Level {
  if (value === null || value === undefined || min === null || min === undefined) return 'none'
  return value < min ? 'critical' : 'good'
}

export function loadLevel(pct: number, capacity: number): Level {
  if (capacity <= 0) return 'none'
  if (pct >= LOAD_CRITICAL_PCT) return 'critical'
  return pct >= LOAD_WARNING_PCT ? 'warning' : 'good'
}

export const queueLevel = (waiting: number): Level => (waiting > 0 ? 'warning' : 'good')

export const fmtInt = (n: number | null | undefined): string => (n === null || n === undefined ? '—' : Math.round(n).toLocaleString('zh-CN'))

/** 大数用「万 / 亿」表示。 */
export function fmtCompact(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—'
  const abs = Math.abs(n)
  if (abs >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`
  if (abs >= 1e6) return `${Math.round(n / 1e4)} 万`
  if (abs >= 1e4) return `${(n / 1e4).toFixed(1)} 万`
  return abs >= 100 ? fmtInt(n) : String(Math.round(n * 10) / 10)
}

/** ratio 是 0–1 的小数。 */
export const fmtRatio = (ratio: number | null | undefined, digits = 2): string =>
  ratio === null || ratio === undefined ? '—' : `${(ratio * 100).toFixed(digits)}%`

export const fmtPct = (pct: number | null | undefined, digits = 0): string =>
  pct === null || pct === undefined ? '—' : `${pct.toFixed(digits)}%`

export function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${(ms / 60_000).toFixed(1)} min`
}

export function fmtDuration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return '—'
  if (sec < 60) return `${sec} 秒`
  if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`
  return `${Math.floor(sec / 3600)} 小时 ${Math.floor((sec % 3600) / 60)} 分`
}

/** 趋势粒度：1m → 1 分钟，5m → 5 分钟，1h → 1 小时。 */
export function fmtBucket(bucket: string): string {
  const m = bucket.match(/^(\d+)([smh])$/)
  if (!m) return bucket
  return `${m[1]} ${{ s: '秒', m: '分钟', h: '小时' }[m[2] as 's' | 'm' | 'h']}`
}

const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false })
/** ISO 时间 → 东八区 HH:mm。 */
export const fmtClock = (iso: string): string => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : clock.format(d)
}

/** 坐标轴上限取 1 / 2 / 2.5 / 5 / 10 的倍数。 */
export function niceMax(max: number): number {
  if (!(max > 0)) return 1
  const mag = 10 ** Math.floor(Math.log10(max))
  for (const step of [1, 2, 2.5, 5, 10]) if (mag * step >= max) return mag * step
  return mag * 10
}
