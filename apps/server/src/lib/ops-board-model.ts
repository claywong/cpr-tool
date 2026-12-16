/**
 * 运维看板的数据结构，以及把 sub2api 运维接口原始返回整理成看板数据的纯函数。
 * 字段来源：sub2api 的 ops_realtime_models.go、ops_dashboard_models.go、ops_settings_models.go。
 * @author wangzhong
 */
import { toPerformance, type BoardPerformance } from './ops-board-performance'
import { boolOrNull, list, num, numOrNull, obj, str, strOrNull, type Raw } from './raw'

export type { AccountPerfRow, BoardPerformance } from './ops-board-performance'

export const BOARD_RANGES = ['5m', '30m', '1h', '6h', '24h'] as const
export type BoardRange = (typeof BOARD_RANGES)[number]
export const isBoardRange = (v: unknown): v is BoardRange => BOARD_RANGES.includes(v as BoardRange)

export interface Rate { current: number; peak: number; avg: number }
export interface Percentiles {
  p50: number | null; p90: number | null; p95: number | null; p99: number | null; avg: number | null; max: number | null
}

/** 所选时间范围内的请求汇总。比率是 0–1 的小数。 */
export interface BoardOverview {
  startTime: string
  endTime: string
  healthScore: number
  sla: number | null
  errorRate: number | null
  upstreamErrorRate: number | null
  requestTotal: number
  successCount: number
  errorCountTotal: number
  errorCountSla: number
  businessLimited: number
  upstream429: number
  upstream529: number
  upstreamOther: number
  tokenConsumed: number
  qps: Rate
  tps: Rate
  duration: Percentiles
  ttft: Percentiles
}

/** 最近一次系统采样（每分钟一次）。 */
export interface BoardSystem {
  at: string
  cpuPct: number | null
  memPct: number | null
  dbOk: boolean | null
  redisOk: boolean | null
  dbConnActive: number | null
  dbMaxConns: number | null
  goroutines: number | null
  /** 采样时刻全部可调度账号的排队数之和 */
  queueDepth: number | null
}

export interface BoardJob {
  name: string
  lastRunAt: string | null
  lastSuccessAt: string | null
  lastErrorAt: string | null
  lastError: string | null
  lastResult: string | null
  /** 最近一次失败晚于最近一次成功 */
  failing: boolean
}

export interface TrendPoint {
  t: string
  requests: number
  tokens: number
  errorsSla: number
  businessLimited: number
  upstream429: number
  upstreamOther: number
}

export interface PlatformTraffic { platform: string; requests: number; tokens: number }

/** 账号当前状态：可用，或不可用的原因。 */
export type AccountState = 'available' | UnavailableReason

export interface ConcurrencyRow {
  key: string
  name: string
  platform: string
  /** 账号行：所属的全部分组，用「、」连接 */
  group: string
  inUse: number
  /** 配置并发：账号并发上限之和，含暂停、限流、错误、停用的账号（sub2api 运维页的口径） */
  capacity: number
  /** 可用并发：只计当前可用账号的并发上限；缺少账号可用性数据时为 null */
  availableCapacity: number | null
  waiting: number
  /** 0–100。汇总行 = 使用 / 可用并发；账号行和用户行 = 使用 / 并发上限 */
  loadPct: number
  /** 只有账号行有：当前状态；缺少账号可用性数据时为 null */
  state?: AccountState | null
}
export interface ConcurrencyTotal { inUse: number; capacity: number; availableCapacity: number | null; waiting: number; loadPct: number }

export interface BoardConcurrency {
  enabled: boolean
  /** 全部账号之和：同一账号只计一次 */
  total: ConcurrencyTotal
  platforms: ConcurrencyRow[]
  /** 一个账号可以属于多个分组，分组之间不能相加 */
  groups: ConcurrencyRow[]
  accounts: ConcurrencyRow[]
}

export interface BoardUserConcurrency { enabled: boolean; total: ConcurrencyTotal; users: ConcurrencyRow[] }

export interface AvailabilityRow {
  platform: string
  total: number
  available: number
  rateLimited: number
  error: number
  /** 其余不可用：过载、临时不可调度、暂停调度、停用 */
  other: number
}

export type UnavailableReason = 'error' | 'rate_limited' | 'overloaded' | 'temp_unschedulable' | 'inactive' | 'paused'

export interface UnavailableAccount {
  id: string
  name: string
  platform: string
  group: string
  reason: UnavailableReason
  untilAt: string | null
  remainingSec: number | null
  message: string
}

export interface BoardAvailability { enabled: boolean; platforms: AvailabilityRow[]; total: AvailabilityRow; unavailable: UnavailableAccount[] }

/** sub2api 的指标阈值配置；超过阈值的指标显示为红色。 */
export interface BoardThresholds {
  slaPercentMin: number | null
  ttftP99MsMax: number | null
  errorRatePercentMax: number | null
  upstreamErrorRatePercentMax: number | null
}

export interface OpsBoard {
  generatedAt: string
  range: BoardRange
  /** 当前选中的平台；空字符串表示全部平台 */
  platform: string
  /** 可选的平台（不受当前选择影响） */
  platforms: string[]
  /** 趋势点的时间粒度，例如 1m */
  bucket: string
  overview: BoardOverview | null
  system: BoardSystem | null
  jobs: BoardJob[]
  trend: TrendPoint[]
  byPlatform: PlatformTraffic[]
  concurrency: BoardConcurrency | null
  users: BoardUserConcurrency | null
  availability: BoardAvailability | null
  thresholds: BoardThresholds | null
  /** 每个账号最近窗口内的 TTFT、token 速度、上游错误 */
  performance: BoardPerformance | null
  /** 读取失败的部分：key 是部分名，value 是原因 */
  errors: Record<string, string>
}

export type BoardPart = 'snapshot' | 'concurrency' | 'users' | 'availability' | 'thresholds' | 'accountGroups' | 'performance'

/** 平台名只允许小写字母、数字、下划线、短横线；空字符串表示全部平台。 */
export const isPlatformFilter = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9_-]{0,32}$/.test(v)

/** 账号所属的一个分组（来自账号列表接口）。 */
export interface AccountGroupRef { id: string; name: string; platform: string }

const loadPct = (inUse: number, capacity: number): number => (capacity > 0 ? (inUse / capacity) * 100 : 0)

function toRate(v: unknown): Rate {
  const x = obj(v)
  return { current: num(x.current), peak: num(x.peak), avg: num(x.avg) }
}

function toPercentiles(v: unknown): Percentiles {
  const x = obj(v)
  return {
    p50: numOrNull(x.p50_ms), p90: numOrNull(x.p90_ms), p95: numOrNull(x.p95_ms),
    p99: numOrNull(x.p99_ms), avg: numOrNull(x.avg_ms), max: numOrNull(x.max_ms),
  }
}

export function toOverview(raw: unknown): BoardOverview | null {
  const o = obj(raw)
  if (!('request_count_total' in o)) return null
  return {
    startTime: str(o.start_time),
    endTime: str(o.end_time),
    healthScore: num(o.health_score),
    sla: numOrNull(o.sla),
    errorRate: numOrNull(o.error_rate),
    upstreamErrorRate: numOrNull(o.upstream_error_rate),
    requestTotal: num(o.request_count_total),
    successCount: num(o.success_count),
    errorCountTotal: num(o.error_count_total),
    errorCountSla: num(o.error_count_sla),
    businessLimited: num(o.business_limited_count),
    upstream429: num(o.upstream_429_count),
    upstream529: num(o.upstream_529_count),
    upstreamOther: num(o.upstream_error_count_excl_429_529),
    tokenConsumed: num(o.token_consumed),
    qps: toRate(o.qps),
    tps: toRate(o.tps),
    duration: toPercentiles(o.duration),
    ttft: toPercentiles(o.ttft),
  }
}

export function toSystem(raw: unknown): BoardSystem | null {
  const s = obj(raw)
  if (!s.created_at) return null
  return {
    at: str(s.created_at),
    cpuPct: numOrNull(s.cpu_usage_percent),
    memPct: numOrNull(s.memory_usage_percent),
    dbOk: boolOrNull(s.db_ok),
    redisOk: boolOrNull(s.redis_ok),
    dbConnActive: numOrNull(s.db_conn_active),
    dbMaxConns: numOrNull(s.db_max_open_conns),
    goroutines: numOrNull(s.goroutine_count),
    queueDepth: numOrNull(s.concurrency_queue_depth),
  }
}

export function toJobs(raw: unknown): BoardJob[] {
  return list(raw).map((j) => {
    const lastErrorAt = strOrNull(j.last_error_at)
    const lastSuccessAt = strOrNull(j.last_success_at)
    const failing = lastErrorAt !== null && (lastSuccessAt === null || Date.parse(lastErrorAt) > Date.parse(lastSuccessAt))
    return {
      name: str(j.job_name),
      lastRunAt: strOrNull(j.last_run_at),
      lastSuccessAt,
      lastErrorAt,
      lastError: strOrNull(j.last_error),
      lastResult: strOrNull(j.last_result),
      failing,
    }
  })
}

/** 按时间合并吞吐趋势与错误趋势。两边缺少的时间点按 0 计。 */
export function toTrend(throughput: unknown, errors: unknown): TrendPoint[] {
  const byT = new Map<string, TrendPoint>()
  const at = (t: string): TrendPoint => {
    let p = byT.get(t)
    if (!p) {
      p = { t, requests: 0, tokens: 0, errorsSla: 0, businessLimited: 0, upstream429: 0, upstreamOther: 0 }
      byT.set(t, p)
    }
    return p
  }
  for (const x of list(obj(throughput).points)) {
    const p = at(str(x.bucket_start))
    p.requests = num(x.request_count)
    p.tokens = num(x.token_consumed)
  }
  for (const x of list(obj(errors).points)) {
    const p = at(str(x.bucket_start))
    p.errorsSla = num(x.error_count_sla)
    p.businessLimited = num(x.business_limited_count)
    p.upstream429 = num(x.upstream_429_count)
    p.upstreamOther = num(x.upstream_error_count_excl_429_529)
  }
  return [...byT.values()].filter((p) => p.t !== '').sort((a, b) => Date.parse(a.t) - Date.parse(b.t))
}

/** 趋势粒度字符串（例如 1m、5m、1h）转秒；无法识别时返回 null。 */
export function bucketSeconds(bucket: string): number | null {
  const m = bucket.match(/^(\d+)([smh])$/)
  if (!m) return null
  return Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2] as 's' | 'm' | 'h']
}

/** 去掉还没结束的时间段：这些点的数据不全，画出来像流量骤降。 */
export function dropOpenBuckets(points: TrendPoint[], bucket: string, nowMs: number): TrendPoint[] {
  const sec = bucketSeconds(bucket)
  if (sec === null) return points
  return points.filter((p) => Date.parse(p.t) + sec * 1000 <= nowMs)
}

export function toPlatformTraffic(throughput: unknown): PlatformTraffic[] {
  return list(obj(throughput).by_platform)
    .map((x) => ({ platform: str(x.platform), requests: num(x.request_count), tokens: num(x.token_consumed) }))
    .sort((a, b) => b.requests - a.requests)
}

function toConcurrencyRow(key: string, name: string, x: Raw): ConcurrencyRow {
  const inUse = num(x.current_in_use)
  const capacity = num(x.max_capacity)
  return {
    key, name, platform: str(x.platform), group: str(x.group_name), inUse, capacity,
    availableCapacity: null, waiting: num(x.waiting_in_queue), loadPct: loadPct(inUse, capacity),
  }
}

/** 排队多的在前，其次负载高的在前。 */
function byPressure(a: ConcurrencyRow, b: ConcurrencyRow): number {
  return b.waiting - a.waiting || b.loadPct - a.loadPct || b.inUse - a.inUse || a.name.localeCompare(b.name)
}

/** 汇总行的负载 = 使用 / 可用并发。可用并发为 0 但仍有占用时按 100% 计。 */
function aggregateLoad(inUse: number, capacity: number, availableCapacity: number | null): number {
  const base = availableCapacity ?? capacity
  if (base > 0) return (inUse / base) * 100
  return inUse > 0 ? 100 : 0
}

function sumRows(rows: ConcurrencyRow[]): ConcurrencyTotal {
  const inUse = rows.reduce((s, r) => s + r.inUse, 0)
  const capacity = rows.reduce((s, r) => s + r.capacity, 0)
  const waiting = rows.reduce((s, r) => s + r.waiting, 0)
  const unknown = rows.some((r) => r.availableCapacity === null)
  const availableCapacity = unknown ? null : rows.reduce((s, r) => s + (r.availableCapacity ?? 0), 0)
  return { inUse, capacity, availableCapacity, waiting, loadPct: aggregateLoad(inUse, capacity, availableCapacity) }
}

function aggregateRow(key: string, name: string, platform: string, members: ConcurrencyRow[]): ConcurrencyRow {
  return { key, name, platform, group: '', ...sumRows(members) }
}

/** 按账号的某个属性分组汇总；一个账号可以出现在多个组里。 */
function aggregateBy(
  accounts: ConcurrencyRow[],
  keysOf: (a: ConcurrencyRow) => { key: string; name: string; platform: string }[],
): ConcurrencyRow[] {
  const buckets = new Map<string, { name: string; platform: string; rows: ConcurrencyRow[] }>()
  for (const a of accounts) {
    for (const k of keysOf(a)) {
      const b = buckets.get(k.key) ?? { name: k.name, platform: k.platform, rows: [] }
      b.rows.push(a)
      buckets.set(k.key, b)
    }
  }
  return [...buckets].map(([key, b]) => aggregateRow(key, b.name, b.platform, b.rows)).sort(byPressure)
}

/** 账号 ID → 当前状态。可用性接口没有数据或实时监控关闭时返回 null。 */
export function toAccountStates(availability: unknown, nowMs: number): Map<string, AccountState> | null {
  const d = obj(availability)
  if (d.enabled !== true) return null
  const out = new Map<string, AccountState>()
  for (const x of list(d.account)) out.set(str(x.account_id), x.is_available === true ? 'available' : toUnavailable(x, nowMs).reason)
  return out
}

/**
 * 并发与排队。平台、分组、合计都由账号行重新汇总：
 * - 可用并发只计当前可用账号；配置并发与 sub2api 运维页一致，含不可用账号。
 * - 有账号分组归属时，按完整归属汇总分组；没有时退回 sub2api 的分组数据（可用并发未知）。
 */
export function toConcurrency(
  raw: unknown,
  states: Map<string, AccountState> | null,
  accountGroups: Map<string, AccountGroupRef[]> | null,
): BoardConcurrency | null {
  const d = obj(raw)
  if (!('enabled' in d)) return null
  const accounts = list(d.account).map((x) => {
    const row = toConcurrencyRow(str(x.account_id), str(x.account_name), x)
    row.state = states ? states.get(row.key) ?? null : null
    row.availableCapacity = states ? (row.state === 'available' ? row.capacity : 0) : null
    const groups = accountGroups?.get(row.key)
    if (groups) row.group = groups.map((g) => g.name).join('、')
    return row
  }).sort(byPressure)
  const platforms = aggregateBy(accounts.filter((a) => a.platform !== ''), (a) => [{ key: a.platform, name: a.platform, platform: a.platform }])
  const groups = accountGroups
    ? aggregateBy(accounts, (a) => (accountGroups.get(a.key) ?? []).map((g) => ({ key: g.id, name: g.name, platform: g.platform })))
    : list(d.group).map((x) => toConcurrencyRow(str(x.group_id), str(x.group_name), x)).sort(byPressure)
  return { enabled: d.enabled === true, total: sumRows(accounts), platforms, groups, accounts }
}

export function toUserConcurrency(raw: unknown): BoardUserConcurrency | null {
  const d = obj(raw)
  if (!('enabled' in d)) return null
  const users = list(d.user)
    .map((x) => {
      const row = toConcurrencyRow(str(x.user_id), str(x.username) || str(x.user_email) || `#${str(x.user_id)}`, x)
      // 用户没有可用性的概念，可用并发就是用户的并发上限
      row.availableCapacity = row.capacity
      return row
    })
    .sort(byPressure)
  return { enabled: d.enabled === true, total: sumRows(users), users }
}

function remainingUntil(until: string | null, nowMs: number): number | null {
  if (!until) return null
  const ms = Date.parse(until) - nowMs
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null
}

/**
 * 判断账号不可用的原因。判定顺序与 sub2api 的 ops_account_availability.go 一致：
 * 接口不返回 schedulable，所以其他条件都不满足、状态仍是 active 时，原因只能是「暂停调度」。
 */
function toUnavailable(x: Raw, nowMs: number): UnavailableAccount {
  const tempUntil = strOrNull(x.temp_unschedulable_until)
  const tempActive = tempUntil !== null && Date.parse(tempUntil) > nowMs
  let reason: UnavailableReason = 'paused'
  let untilAt: string | null = null
  let remainingSec: number | null = null
  if (x.has_error === true) reason = 'error'
  else if (x.is_rate_limited === true) {
    reason = 'rate_limited'
    untilAt = strOrNull(x.rate_limit_reset_at)
    remainingSec = numOrNull(x.rate_limit_remaining_sec) ?? remainingUntil(untilAt, nowMs)
  } else if (x.is_overloaded === true) {
    reason = 'overloaded'
    untilAt = strOrNull(x.overload_until)
    remainingSec = numOrNull(x.overload_remaining_sec) ?? remainingUntil(untilAt, nowMs)
  } else if (tempActive) {
    reason = 'temp_unschedulable'
    untilAt = tempUntil
    remainingSec = remainingUntil(tempUntil, nowMs)
  } else if (str(x.status) !== 'active') reason = 'inactive'
  return {
    id: str(x.account_id), name: str(x.account_name), platform: str(x.platform), group: str(x.group_name),
    reason, untilAt, remainingSec, message: str(x.error_message),
  }
}

const REASON_ORDER: UnavailableReason[] = ['error', 'rate_limited', 'overloaded', 'temp_unschedulable', 'inactive', 'paused']

export function toAvailability(raw: unknown, nowMs: number): BoardAvailability | null {
  const d = obj(raw)
  if (!('enabled' in d)) return null
  const platforms: AvailabilityRow[] = list(d.platform).map((x) => {
    const total = num(x.total_accounts)
    const available = num(x.available_count)
    const rateLimited = num(x.rate_limit_count)
    const error = num(x.error_count)
    return { platform: str(x.platform), total, available, rateLimited, error, other: Math.max(0, total - available - rateLimited - error) }
  }).sort((a, b) => b.total - a.total)
  const total: AvailabilityRow = { platform: '合计', total: 0, available: 0, rateLimited: 0, error: 0, other: 0 }
  for (const p of platforms) {
    total.total += p.total
    total.available += p.available
    total.rateLimited += p.rateLimited
    total.error += p.error
    total.other += p.other
  }
  const unavailable = list(d.account)
    .filter((x) => x.is_available === false)
    .map((x) => toUnavailable(x, nowMs))
    .sort((a, b) => REASON_ORDER.indexOf(a.reason) - REASON_ORDER.indexOf(b.reason) || a.name.localeCompare(b.name))
  return { enabled: d.enabled === true, platforms, total, unavailable }
}

export function toThresholds(raw: unknown): BoardThresholds | null {
  const t = obj(raw)
  if (Object.keys(t).length === 0) return null
  return {
    slaPercentMin: numOrNull(t.sla_percent_min),
    ttftP99MsMax: numOrNull(t.ttft_p99_ms_max),
    errorRatePercentMax: numOrNull(t.request_error_rate_percent_max),
    upstreamErrorRatePercentMax: numOrNull(t.upstream_error_rate_percent_max),
  }
}

/**
 * 只保留某个平台的条目。并发与可用性接口的 platform / group / account 三个字典都带 platform 字段。
 * platform 为空字符串时原样返回。
 */
export function onlyPlatform(raw: unknown, platform: string): unknown {
  if (!platform || raw === undefined || raw === null) return raw
  const d: Raw = { ...obj(raw) }
  for (const key of ['platform', 'group', 'account']) {
    d[key] = Object.fromEntries(Object.entries(obj(d[key])).filter(([, v]) => str(obj(v).platform) === platform))
  }
  return d
}

/** 可选平台：取自未过滤的并发与可用性数据中出现过的平台。 */
export function listPlatforms(...raws: unknown[]): string[] {
  const out = new Set<string>()
  for (const raw of raws) for (const x of list(obj(raw).account)) if (str(x.platform)) out.add(str(x.platform))
  return [...out].sort()
}

/** 当前平台下的账号 ID（来自并发数据），用于读取账号性能。 */
export function accountIdsOf(concurrency: unknown, platform: string): string[] {
  return list(obj(onlyPlatform(concurrency, platform)).account).map((x) => str(x.account_id)).filter(Boolean)
}

/**
 * 把各接口的原始返回拼成看板。某部分读取失败时，该部分为空，原因写在 errors。
 * data 里的并发与可用性是全部平台的数据，这里按 platform 过滤；概览快照已由 sub2api 按平台过滤。
 */
export function assembleBoard(
  range: BoardRange,
  platform: string,
  data: Partial<Record<BoardPart, unknown>>,
  errors: Record<string, string>,
  nowMs: number,
): OpsBoard {
  const snapshot = obj(data.snapshot)
  const overview = obj(snapshot.overview)
  const throughput = obj(snapshot.throughput_trend)
  const bucket = str(throughput.bucket)
  const accountGroups = data.accountGroups instanceof Map ? (data.accountGroups as Map<string, AccountGroupRef[]>) : null
  const concurrencyRaw = onlyPlatform(data.concurrency, platform)
  const availabilityRaw = onlyPlatform(data.availability, platform)
  const states = toAccountStates(availabilityRaw, nowMs)
  const concurrency = toConcurrency(concurrencyRaw, states, accountGroups)
  return {
    generatedAt: new Date(nowMs).toISOString(),
    range,
    platform,
    platforms: listPlatforms(data.concurrency, data.availability),
    bucket,
    overview: toOverview(overview),
    system: toSystem(overview.system_metrics),
    jobs: toJobs(overview.job_heartbeats),
    trend: dropOpenBuckets(toTrend(throughput, snapshot.error_trend), bucket, nowMs),
    byPlatform: toPlatformTraffic(throughput),
    concurrency,
    users: toUserConcurrency(data.users),
    availability: toAvailability(availabilityRaw, nowMs),
    thresholds: toThresholds(data.thresholds),
    performance: data.performance instanceof Map && concurrency
      ? toPerformance(data.performance as Map<string, Raw>, concurrency.accounts)
      : null,
    errors,
  }
}
