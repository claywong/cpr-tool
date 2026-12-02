/** 后端接口封装。沿用 cpr 的信封 { code, message, data }。 */
export type AccountStatus =
  | 'pending' | 'authorizing' | 'authorized' | 'importing' | 'imported'
  | 'auth_failed' | 'import_failed' | 'import_unknown'

export interface Account {
  id: number
  email: string
  status: AccountStatus
  error: string | null
  attempts: number
  hasRt: boolean
  updatedAt: string
}

export interface Health {
  version: string
  cpr: { ok: boolean; message: string }
  counts: Record<string, number>
  runningJobId: number | null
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
  const headers: Record<string, string> = { 'content-type': 'application/json' }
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
  importText: (text: string) =>
    request<{ added: number; skipped: { line: number; reason: string }[] }>('/api/accounts/import-text', {
      method: 'POST', body: JSON.stringify({ text }),
    }),
  remove: (id: number) => request<null>(`/api/accounts/${id}`, { method: 'DELETE' }),
  startJob: (body: { accountIds?: number[]; statuses?: string[]; retryCount?: number; workspaceId?: string }) =>
    request<{ jobId: number }>('/api/jobs', { method: 'POST', body: JSON.stringify(body) }),
  latestJob: () => request<Job | null>('/api/jobs/latest'),
  stopJob: (id: number) => request<null>(`/api/jobs/${id}/stop`, { method: 'POST' }),
  eventsUrl: (id: number) => `/api/jobs/${id}/events${getToken() ? `?token=${encodeURIComponent(getToken())}` : ''}`,
}
