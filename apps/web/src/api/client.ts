/** 后端接口封装。沿用 cpr 的信封 { code, message, data }。 */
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
  warning: string | null
  upstreamAccountId: string | null
  updatedAt: string
}

export interface Health {
  version: string
  cpr: { ok: boolean; message: string }
  counts: Record<string, number>
  runningJobId: number | null
}

export interface CprAccount {
  id: string
  email: string | null
  name: string
  status: string
  errorMessage: string | null
  errorReason: string | null
  upstreamAccountId: string | null
  planType: string
  enabled: boolean
  hasRefreshToken: boolean
  addedAt: string
  /** 邮箱能对上本地账号时才有值 */
  localAccountId: number | null
  localStatus: AccountStatus | null
}

export interface PageMeta { page: number; pageSize: number; total: number; totalPages: number }

export type ProxyMode = 'none' | 'fixed' | 'rotate' | 'least_used'
export interface ImportSettings {
  groupIds: string[]
  enabled: boolean
  weight: number
  concurrencyLimit: number | null
  proxyMode: ProxyMode
  proxyIds: string[]
  pinWorkspace: boolean
  cleanupFree: boolean
  reuseProxy: boolean
}
export interface CprGroup { id: string; name: string; enabled: boolean; color: string }
export interface CprProxy { id: string; name: string; endpoint: string; enabled: boolean; accountCount: number }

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
  cprAccountId: string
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
  cprAccounts: (q: { search?: string; page?: number; pageSize?: number }) => {
    const p = new URLSearchParams()
    Object.entries(q).forEach(([k, v]) => v !== undefined && v !== '' && p.set(k, String(v)))
    return request<{ items: CprAccount[]; page: PageMeta }>(`/api/cpr/accounts?${p}`)
  },
  getSettings: () => request<ImportSettings>('/api/settings'),
  saveSettings: (s: ImportSettings) => request<ImportSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(s) }),
  cprOptions: () => request<{ groups: CprGroup[]; proxies: CprProxy[] }>('/api/cpr/options'),
  guard: () => request<GuardInfo>('/api/guard'),
  saveGuard: (g: GuardSettings) => request<GuardSettings>('/api/guard', { method: 'PUT', body: JSON.stringify(g) }),
  guardCheck: () => request<GuardTick>('/api/guard/check', { method: 'POST' }),
  importText: (text: string) =>
    request<{ added: number; addedIds: number[]; skipped: { line: number; reason: string }[] }>('/api/accounts/import-text', {
      method: 'POST', body: JSON.stringify({ text }),
    }),
  removeMany: (ids: number[], deleteCpr: boolean) =>
    request<{ removed: number; cprRemoved: number }>('/api/accounts/delete', {
      method: 'POST', body: JSON.stringify({ ids, deleteCpr }),
    }),
  startJob: (body: { accountIds?: number[]; statuses?: string[]; retryCount?: number; workspaceId?: string }) =>
    request<{ jobId: number }>('/api/jobs', { method: 'POST', body: JSON.stringify(body) }),
  latestJob: () => request<Job | null>('/api/jobs/latest'),
  stopJob: (id: number) => request<null>(`/api/jobs/${id}/stop`, { method: 'POST' }),
  eventsUrl: (id: number) => `/api/jobs/${id}/events${getToken() ? `?token=${encodeURIComponent(getToken())}` : ''}`,
}
