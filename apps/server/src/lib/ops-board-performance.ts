import type { AccountState, ConcurrencyRow } from './ops-board-model'
import { num, numOrNull, obj, str, strOrNull, type Raw } from './raw'

/**
 * 账号性能：每个账号最近一个窗口内的平均 TTFT、token 速度、上游错误。
 * 窗口长度是 sub2api 的设置项 account-performance.window_minutes（4code.us 为 60 分钟）。
 * 数据来自 sub2api-ranxi2001 的 POST /api/v1/admin/accounts/performance
 * （统计 SQL 见 backend/internal/repository/account_performance.go）：
 * - token 速度 = 每个请求的输出 token 数 ÷ 请求总耗时，再取平均；只计输出 ≥ 2 个 token 的请求。
 * - TTFT = 流式请求首 token 时间的平均值。
 * - 上游错误来自 sub2api 进程内记录的上游 HTTP 响应；进程启动不满一个窗口时统计不完整。
 * - TTFT、token 速度来自 sub2api 后台计算的缓存（repository/account_performance_display_cache.go）：
 *   缓存里没有时状态为 pending、数值为空，并在后台排队计算，下一次读取才有值。
 * @author wangzhong
 */
/** ready：缓存新鲜；stale：缓存过期，正在重算；pending：还没算出来；unavailable：缓存不可用。 */
export type PerfStatisticsStatus = 'ready' | 'stale' | 'pending' | 'unavailable' | ''

export interface AccountPerfRow {
  id: string
  name: string
  platform: string
  group: string
  state: AccountState | null
  /** 当前使用并发（实时，不随窗口变化） */
  inUse: number
  /** 账号并发上限（总并发） */
  capacity: number
  /** 当前排队数 */
  waiting: number
  /** 窗口内的上游 HTTP 响应数 */
  upstreamTotal: number
  upstreamFailures: number
  /** 其中被上游限流的次数 */
  upstreamRateLimited: number
  /** 失败比例，0–100 */
  upstreamPercent: number | null
  ttftMs: number | null
  ttftSamples: number
  /** 输出 token / 秒 */
  tps: number | null
  tpsSamples: number
  /** 缓存命中比例，0–100 */
  cachePercent: number | null
  /** TTFT、token 速度的统计状态 */
  statisticsStatus: PerfStatisticsStatus
  /** TTFT、token 速度的计算时间 */
  statisticsAt: string | null
  /** 被 sub2api 的账号性能规则暂停 */
  perfPaused: boolean
  perfReason: string
}

export interface BoardPerformance {
  windowStart: string | null
  windowEnd: string | null
  /** 上游错误统计是否覆盖了整个窗口；sub2api 进程启动不满一个窗口时为 false */
  upstreamWindowComplete: boolean
  rows: AccountPerfRow[]
}

const STATUSES: PerfStatisticsStatus[] = ['ready', 'stale', 'pending', 'unavailable']

function toPerfRow(a: ConcurrencyRow, p: Raw): AccountPerfRow {
  const up = obj(p.upstream_error)
  return {
    id: a.key,
    name: a.name,
    platform: a.platform,
    group: a.group,
    state: a.state ?? null,
    inUse: a.inUse,
    capacity: a.capacity,
    waiting: a.waiting,
    upstreamTotal: num(up.total),
    upstreamFailures: num(up.failures),
    upstreamRateLimited: num(up.rate_limited),
    upstreamPercent: numOrNull(up.percent),
    ttftMs: numOrNull(p.avg_ttft_ms),
    ttftSamples: num(p.ttft_samples),
    tps: numOrNull(p.avg_tps),
    tpsSamples: num(p.tps_samples),
    cachePercent: numOrNull(p.avg_cache_percent),
    statisticsStatus: STATUSES.includes(p.statistics_status as PerfStatisticsStatus) ? (p.statistics_status as PerfStatisticsStatus) : '',
    statisticsAt: strOrNull(p.statistics_updated_at),
    perfPaused: p.paused === true,
    perfReason: str(p.reason),
  }
}

/** 以并发数据里的账号为准（已按平台过滤），合并性能数据。上游失败多的在前，其次请求多的在前。 */
export function toPerformance(perf: Map<string, Raw>, accounts: ConcurrencyRow[]): BoardPerformance {
  let windowStart: string | null = null
  let windowEnd: string | null = null
  let complete = true
  const rows = accounts.map((a) => {
    const p = perf.get(a.key) ?? {}
    windowStart ??= strOrNull(p.window_start)
    windowEnd ??= strOrNull(p.window_end)
    if (obj(p.upstream_error).window_complete === false) complete = false
    return toPerfRow(a, p)
  })
  rows.sort((a, b) => b.upstreamFailures - a.upstreamFailures || b.upstreamTotal - a.upstreamTotal || a.name.localeCompare(b.name))
  return { windowStart, windowEnd, upstreamWindowComplete: complete, rows }
}
