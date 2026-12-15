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
  enabled: boolean
  schedulable: boolean
  priority: number | null
  concurrency: number | null
  currentConcurrency: number | null
  hasRefreshToken: boolean
  addedAt: string
  /** 降智检测情况；查询失败时为 null */
  degradation: Sub2apiDegradation | null
  /** 邮箱能对上本地账号时才有值 */
  localAccountId: number | null
  localStatus: AccountStatus | null
}

export interface PageMeta { page: number; pageSize: number; total: number; totalPages: number }

export type ProxyMode = 'none' | 'fixed' | 'rotate' | 'least_used'
export interface ImportSettings {
  groupIds: string[]
  concurrencyLimit: number | null
  priority: number | null
  rateMultiplier: number | null
  authProvider: 'convert' | 'session'
  proxyMode: ProxyMode
  proxyIds: string[]
  cleanupFree: boolean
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
export interface GuardInfo {
  settings: GuardSettings
  status: { lastTickAt: string | null; nextTickAt: string | null; running: boolean; lastResult: GuardTick | null }
  events: GuardEvent[]
}

export interface JobItem { accountId: number; email: string; status: AccountStatus; message: string | null }
export interface Job { id: number; status: 'running' | 'finished' | 'stopped'; total: number; items: JobItem[] }

const TOKEN_KEY = 'cprToolToken'
export const getToken = (): string => sessionStorage.getItem(TOKEN_KEY) ?? ''
export const setToken = (t: string): void => sessionStorage.setItem(TOKEN_KEY, t)

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  // 没有请求体时不能声明 JSON，否则部分服务端会拒绝空 body
  const headers: Record<string, string> = init.body !== undefined ? { 'content-type': 'application/json' } : {}
  if (getToken()) headers.authorization = `Bearer ${getToken()}`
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
  deleteSub2apiAccounts: (ids: string[]) =>
    request<{ deleted: number }>('/api/sub2api/accounts/delete', { method: 'POST', body: JSON.stringify({ ids }) }),
  getSettings: () => request<ImportSettings>('/api/settings'),
  saveSettings: (s: ImportSettings) => request<ImportSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(s) }),
  sub2apiOptions: () => request<{ groups: Sub2apiGroup[]; proxies: Sub2apiProxy[] }>('/api/sub2api/options'),
  guard: () => request<GuardInfo>('/api/guard'),
  saveGuard: (g: GuardSettings) => request<GuardSettings>('/api/guard', { method: 'PUT', body: JSON.stringify(g) }),
  guardCheck: () => request<GuardTick>('/api/guard/check', { method: 'POST' }),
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
