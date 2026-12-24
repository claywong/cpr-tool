/** 后端接口封装。沿用 sub2api 管理接口的信封风格 { code, message, data }。 */
export type AccountStatus =
  | 'pending' | 'authorizing' | 'authorized' | 'importing' | 'imported'
  | 'auth_failed' | 'import_failed' | 'import_unknown' | 'free_only'

export interface Account {
  id: number
  email: string
  status: AccountStatus
  error: string | null
  attempts: number
  hasRt: boolean
  /** sub2api 中该邮箱的账号 ID（每个工作空间一条），逗号分隔 */
  sub2apiAccountIds: string | null
  planType: string | null
  /** 购买价格，单位为分 */
  priceCents: number | null
  /** 理论过期时间，ISO 8601（UTC） */
  expiresAt: string | null
  /** 采购订单号；手工导入的账号为空 */
  orderNo: string | null
  /** 账号加入本地列表的时间，ISO 8601（UTC） */
  createdAt: string
  updatedAt: string
}

/** 导入时随本批账号一起保存的购买信息；price 的单位是元。 */
export interface ImportPlan {
  planType?: string
  price?: number
  expiresAt?: string
}

export interface Health {
  version: string
  sub2api: { ok: boolean; message: string }
  counts: Record<string, number>
  runningJobId: number | null
}

export interface Sub2apiDegradation {
  percent: number | null
  samples: number
  paused: boolean
  planEnabled: boolean
}

export interface UsageWindow {
  percent: number
  resetAt: string | null
}

/** 5h / 周限使用率快照（sub2api 定期采集，不是实时值） */
export interface AccountUsage {
  fiveHour: UsageWindow | null
  sevenDay: UsageWindow | null
  updatedAt: string | null
}

export interface Sub2apiAccount {
  id: string
  email: string | null
  name: string
  status: string
  errorMessage: string | null
  errorReason: string | null
  upstreamAccountId: string | null
  planType: string
  outboundProxyId: string | null
  /** 账号所在分组；未分组为空数组 */
  groups: { id: string; name: string; platform: string }[]
  enabled: boolean
  schedulable: boolean
  priority: number | null
  concurrency: number | null
  currentConcurrency: number | null
  usage: AccountUsage | null
  hasRefreshToken: boolean
  addedAt: string
  /** 降智检测情况；查询失败时为 null */
  degradation: Sub2apiDegradation | null
  /** 邮箱能对上本地账号时才有值 */
  localAccountId: number | null
  localStatus: AccountStatus | null
}

export interface PageMeta { page: number; pageSize: number; total: number; totalPages: number }

export type ProxyMode = 'none' | 'fixed' | 'rotate' | 'least_used' | 'request'
export interface ImportSettings {
  groupIds: string[]
  concurrencyLimit: number | null
  priority: number | null
  rateMultiplier: number | null
  authProvider: 'convert' | 'session'
  proxyMode: ProxyMode
  proxyIds: string[]
  cleanupFree: boolean
  registerCredentialOps: boolean
  enableWsAndAudio: boolean
  reuseProxy: boolean
}
export interface Sub2apiGroup { id: string; name: string; enabled: boolean; platform: string }
export interface Sub2apiProxy { id: string; name: string; endpoint: string; enabled: boolean; accountCount: number }

export interface GuardSettings {
  enabled: boolean
  mode: 'dry_run' | 'auto'
  intervalMinutes: number
  perRoundLimit: number
  dailyLimit: number
  reasons: string[]
}
export interface GuardCandidate {
  email: string
  sub2apiAccountId: string
  status: string
  reason: string | null
  localAccountId: number | null
  decision: string
  detail: string
}
export interface GuardTick {
  at: string
  mode: 'dry_run' | 'auto'
  checked: number
  errorCount: number
  candidates: GuardCandidate[]
  skippedReason: string | null
}
export interface GuardEvent { id: number; at: string; kind: string; email: string | null; reason: string | null; message: string | null }
export interface SafetySettings { enabled: boolean; autoPause: boolean; threshold: number; windowMinutes: number }
export interface GuardInfo {
  safety: { settings: SafetySettings; notifyReady: boolean; lastResult: { at: string; error: string | null } | null }
  settings: GuardSettings
  status: { lastTickAt: string | null; nextTickAt: string | null; running: boolean; lastResult: GuardTick | null }
  events: GuardEvent[]
}

/** 运维看板。结构与后端 apps/server/src/lib/ops-board-model.ts 一致。 */
export type BoardRange = '5m' | '30m' | '1h' | '6h' | '24h'
export interface BoardRate { current: number; peak: number; avg: number }
export interface BoardPercentiles {
  p50: number | null; p90: number | null; p95: number | null; p99: number | null; avg: number | null; max: number | null
}
export interface BoardOverview {
  startTime: string; endTime: string; healthScore: number
  sla: number | null; errorRate: number | null; upstreamErrorRate: number | null
  requestTotal: number; successCount: number; errorCountTotal: number; errorCountSla: number; businessLimited: number
  upstream429: number; upstream529: number; upstreamOther: number; tokenConsumed: number
  qps: BoardRate; tps: BoardRate; duration: BoardPercentiles; ttft: BoardPercentiles
}
export interface BoardSystem {
  at: string; cpuPct: number | null; memPct: number | null; dbOk: boolean | null; redisOk: boolean | null
  dbConnActive: number | null; dbMaxConns: number | null; goroutines: number | null; queueDepth: number | null
}
export interface BoardJob {
  name: string; lastRunAt: string | null; lastSuccessAt: string | null; lastErrorAt: string | null
  lastError: string | null; lastResult: string | null; failing: boolean
}
export interface BoardTrendPoint {
  t: string; requests: number; tokens: number; errorsSla: number; businessLimited: number; upstream429: number; upstreamOther: number
}
export type BoardAccountState = 'available' | BoardUnavailableReason
export interface BoardConcurrencyRow {
  key: string; name: string; platform: string; group: string; inUse: number
  /** 配置并发：含暂停、限流、错误、停用的账号 */
  capacity: number
  /** 可用并发：只计当前可用账号；未知时为 null */
  availableCapacity: number | null
  waiting: number; loadPct: number
  /** 只有账号行有 */
  state?: BoardAccountState | null
}
export interface BoardConcurrencyTotal { inUse: number; capacity: number; availableCapacity: number | null; waiting: number; loadPct: number }
export interface BoardAvailabilityRow { platform: string; total: number; available: number; rateLimited: number; error: number; other: number }
export type BoardUnavailableReason = 'error' | 'rate_limited' | 'overloaded' | 'temp_unschedulable' | 'inactive' | 'paused'
export interface BoardUnavailable {
  id: string; name: string; platform: string; group: string; reason: BoardUnavailableReason
  untilAt: string | null; remainingSec: number | null; message: string
}
export interface BoardThresholds {
  slaPercentMin: number | null; ttftP99MsMax: number | null; errorRatePercentMax: number | null; upstreamErrorRatePercentMax: number | null
}
/** 每个账号最近一个窗口内的性能（窗口长度是 sub2api 的设置，4code.us 为 60 分钟）。 */
export interface BoardAccountPerf {
  id: string; name: string; platform: string; group: string; state: BoardAccountState | null
  /** 当前使用并发、账号并发上限（总并发）、当前排队数；实时值，不随性能窗口变化 */
  inUse: number; capacity: number; waiting: number
  upstreamTotal: number; upstreamFailures: number; upstreamRateLimited: number
  /** 0–100 */
  upstreamPercent: number | null
  ttftMs: number | null; ttftSamples: number
  /** 输出 token / 秒 */
  tps: number | null; tpsSamples: number
  cachePercent: number | null
  /** TTFT、token 速度的统计状态：ready 新鲜；stale 过期正在重算；pending 还没算出来；unavailable 不可用 */
  statisticsStatus: 'ready' | 'stale' | 'pending' | 'unavailable' | ''
  statisticsAt: string | null
  perfPaused: boolean; perfReason: string
}
export interface BoardPerformance {
  windowStart: string | null; windowEnd: string | null; upstreamWindowComplete: boolean; rows: BoardAccountPerf[]
}

export interface OpsBoard {
  generatedAt: string
  range: BoardRange
  /** 空字符串表示全部平台 */
  platform: string
  platforms: string[]
  bucket: string
  overview: BoardOverview | null
  system: BoardSystem | null
  jobs: BoardJob[]
  trend: BoardTrendPoint[]
  byPlatform: { platform: string; requests: number; tokens: number }[]
  concurrency: {
    enabled: boolean; total: BoardConcurrencyTotal
    platforms: BoardConcurrencyRow[]; groups: BoardConcurrencyRow[]; accounts: BoardConcurrencyRow[]
  } | null
  users: { enabled: boolean; total: BoardConcurrencyTotal; users: BoardConcurrencyRow[] } | null
  availability: { enabled: boolean; platforms: BoardAvailabilityRow[]; total: BoardAvailabilityRow; unavailable: BoardUnavailable[] } | null
  thresholds: BoardThresholds | null
  performance: BoardPerformance | null
  errors: Record<string, string>
}

export interface JobItem { accountId: number; email: string; status: AccountStatus; message: string | null }
export interface Job { id: number; status: 'running' | 'finished' | 'stopped'; total: number; items: JobItem[] }

const TOKEN_KEY = 'cprToolToken'
// 存 localStorage：同一浏览器只需输入一次，关闭标签页后仍保留。
export const getToken = (): string => localStorage.getItem(TOKEN_KEY) ?? ''
export const setToken = (t: string): void => localStorage.setItem(TOKEN_KEY, t)

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  // 没有请求体时不能声明 JSON，否则部分服务端会拒绝空 body
  const headers: Record<string, string> = init.body !== undefined ? { 'content-type': 'application/json' } : {}
  // 不用 Authorization 头：反向代理可能用它做 Basic Auth，覆盖后会被代理拦截。
  if (getToken()) headers['x-tool-token'] = getToken()
  const res = await fetch(path, { ...init, headers })
  const body = (await res.json().catch(() => null)) as { message?: string; data?: T } | null
  if (!res.ok) throw new ApiError(body?.message ?? `请求失败 ${res.status}`, res.status)
  return body?.data as T
}

export const api = {
  health: () => request<Health>('/api/health'),
  accounts: (q: { status?: string; search?: string; page?: number; pageSize?: number }) => {
    const p = new URLSearchParams()
    Object.entries(q).forEach(([k, v]) => v !== undefined && v !== '' && p.set(k, String(v)))
    return request<{ items: Account[]; total: number; counts: Record<string, number> }>(`/api/accounts?${p}`)
  },
  sub2apiAccounts: (q: { search?: string; page?: number; pageSize?: number; sortBy?: 'priority' | 'created_at'; sortOrder?: 'asc' | 'desc' }) => {
    const p = new URLSearchParams()
    Object.entries(q).forEach(([k, v]) => v !== undefined && v !== '' && p.set(k, String(v)))
    return request<{ items: Sub2apiAccount[]; page: PageMeta }>(`/api/sub2api/accounts?${p}`)
  },
  /** localIds 非空时，同步删除这些本地账号 */
  deleteSub2apiAccounts: (ids: string[], localIds: number[] = []) =>
    request<{ deleted: number; localRemoved: number }>('/api/sub2api/accounts/delete', { method: 'POST', body: JSON.stringify({ ids, localIds }) }),
  getSettings: () => request<ImportSettings>('/api/settings'),
  saveSettings: (s: ImportSettings) => request<ImportSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(s) }),
  sub2apiOptions: () => request<{ groups: Sub2apiGroup[]; proxies: Sub2apiProxy[] }>('/api/sub2api/options'),
  guard: () => request<GuardInfo>('/api/guard'),
  saveGuard: (g: GuardSettings) => request<GuardSettings>('/api/guard', { method: 'PUT', body: JSON.stringify(g) }),
  saveSafety: (s: SafetySettings) => request<SafetySettings>('/api/guard/safety', { method: 'PUT', body: JSON.stringify(s) }),
  guardCheck: () => request<GuardTick>('/api/guard/check', { method: 'POST' }),
  board: (range: BoardRange, platform = '') =>
    request<OpsBoard>(`/api/board?range=${range}&platform=${encodeURIComponent(platform)}`),
  importText: (text: string, plan?: ImportPlan) =>
    request<{ added: number; addedIds: number[]; skipped: { line: number; reason: string }[] }>('/api/accounts/import-text', {
      method: 'POST', body: JSON.stringify({ text, plan }),
    }),
  /** 批量修改购买信息：plan 里存在的键才修改，值为 null 表示清空。 */
  updatePlan: (ids: number[], plan: { planType?: string | null; price?: number | null; expiresAt?: string | null }) =>
    request<{ updated: number }>('/api/accounts/plan', { method: 'PATCH', body: JSON.stringify({ ids, plan }) }),
  removeMany: (ids: number[], deleteRemote: boolean) =>
    request<{ removed: number; sub2apiRemoved: number }>('/api/accounts/delete', {
      method: 'POST', body: JSON.stringify({ ids, deleteRemote }),
    }),
  startJob: (body: { accountIds?: number[]; statuses?: string[] }) =>
    request<{ jobId: number }>('/api/jobs', { method: 'POST', body: JSON.stringify(body) }),
  latestJob: () => request<Job | null>('/api/jobs/latest'),
  stopJob: (id: number) => request<null>(`/api/jobs/${id}/stop`, { method: 'POST' }),
  eventsUrl: (id: number) => `/api/jobs/${id}/events${getToken() ? `?token=${encodeURIComponent(getToken())}` : ''}`,
}
