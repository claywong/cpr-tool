import { scrub } from '../lib/mask'

/**
 * cpr（codex-proxy-rs）管理接口客户端。
 * 导入接口：POST /api/admin/accounts/import，成功返回 HTTP 201 与 data:{importedCount, accountIds}。
 * @author wangzhong
 */
export type ImportOutcome =
  | { kind: 'ok'; accountIds: string[] }
  | { kind: 'rejected'; message: string }
  | { kind: 'unknown'; message: string }

export interface CprClientOptions {
  timeoutMs?: number
  retries?: number
  backoffMs?: number
  fetchImpl?: typeof fetch
}

interface Envelope {
  code?: number
  message?: string
  data?: unknown
}

export interface CprAccount {
  id: string
  email: string | null
  name: string
  status: string
  errorMessage: string | null
  /** status=error 时的具体原因，如 access_token_expired、credential_invalid */
  errorReason: string | null
  /** 上游工作空间 ID（ChatGPT account id） */
  upstreamAccountId: string | null
  planType: string
  /** 账号在 cpr 中绑定的出口代理 ID；未绑定为 null（代理被禁用时仍保留 ID） */
  outboundProxyId: string | null
  enabled: boolean
  hasRefreshToken: boolean
  addedAt: string
}

export interface CprAccountPage {
  items: CprAccount[]
  page: { page: number; pageSize: number; total: number; totalPages: number }
}

export interface CprGroup {
  id: string
  name: string
  enabled: boolean
  color: string
}

export interface CprProxy {
  id: string
  name: string
  /** 形如 scheme://ip:port；cpr 不在其中返回账号密码 */
  endpoint: string
  enabled: boolean
  accountCount: number
}

/** 导入时附带的 cpr 账号设置（分组、权重、并发、启用）与出口代理。 */
export interface ImportExtras {
  settings?: { enabled: boolean; concurrencyLimit: number | null; weight: number; groupIds: string[] }
  outboundProxyId?: string
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export class CprClient {
  private readonly timeoutMs: number
  private readonly retries: number
  private readonly backoffMs: number
  private readonly fetchImpl: typeof fetch

  constructor(
    private readonly baseUrl: string,
    private readonly adminKey: string,
    opts: CprClientOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 60_000
    this.retries = opts.retries ?? 3
    this.backoffMs = opts.backoffMs ?? 1000
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  private async call(path: string, init: RequestInit = {}): Promise<{ status: number; body: Envelope }> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: { 'x-api-key': this.adminKey, 'content-type': 'application/json', ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    const body = (await res.json().catch(() => ({}))) as Envelope
    return { status: res.status, body }
  }

  /** 检查 cpr 连通性与管理密钥是否有效。 */
  async ping(): Promise<{ ok: boolean; message: string }> {
    try {
      const { status, body } = await this.call('/api/admin/accounts?pageSize=1')
      if (status === 200) return { ok: true, message: 'OK' }
      return { ok: false, message: `HTTP ${status}：${scrub(body.message ?? '请求失败')}` }
    } catch (e) {
      return { ok: false, message: `无法连接 cpr：${scrub(errMessage(e))}` }
    }
  }

  /**
   * 导入一个 RT。
   * - 201/200：ok。
   * - 429 / 5xx（非 50202）：退避重试，仍失败则按 rejected 返回。
   * - 50202、网络错误、超时：unknown，由调用方先核对账号目录。
   * - 其他 4xx：rejected。
   */
  async importRefreshToken(rt: string, extras: ImportExtras = {}): Promise<ImportOutcome> {
    const payload = JSON.stringify({
      provider: 'openai',
      data: { accounts: [{ refreshToken: rt }] },
      ...(extras.settings ? { settings: extras.settings } : {}),
      ...(extras.outboundProxyId ? { outboundProxyId: extras.outboundProxyId } : {}),
    })
    let lastMessage = ''
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      if (attempt > 0) await sleep(this.backoffMs * 2 ** (attempt - 1))
      let res: { status: number; body: Envelope }
      try {
        res = await this.call('/api/admin/accounts/import', { method: 'POST', body: payload })
      } catch (e) {
        return { kind: 'unknown', message: `请求 cpr 失败：${scrub(errMessage(e), [rt])}` }
      }
      const { status, body } = res
      const message = scrub(body.message ?? `HTTP ${status}`, [rt])
      if (status === 200 || status === 201) {
        const data = (body.data ?? {}) as { accountIds?: unknown }
        const ids = Array.isArray(data.accountIds) ? data.accountIds.map(String) : []
        return { kind: 'ok', accountIds: ids }
      }
      if (body.code === 50202) return { kind: 'unknown', message }
      if (status === 429 || status >= 500) {
        lastMessage = message
        continue
      }
      return { kind: 'rejected', message }
    }
    return { kind: 'rejected', message: lastMessage || 'cpr 暂不可用' }
  }

  /** 分页列出 cpr 中的全部账号（只读，不含凭据）。 */
  async listAccounts(opts: { page?: number; pageSize?: number; search?: string }): Promise<CprAccountPage> {
    const q = new URLSearchParams({ page: String(opts.page ?? 1), pageSize: String(opts.pageSize ?? 50) })
    if (opts.search) q.set('search', opts.search)
    const { status, body } = await this.call(`/api/admin/accounts?${q}`)
    if (status !== 200) throw new Error(`查询 cpr 账号失败：HTTP ${status} ${scrub(body.message ?? '')}`)
    const data = (body.data ?? {}) as { items?: Record<string, unknown>[]; page?: CprAccountPage['page'] }
    const items = (data.items ?? []).map((i) => ({
      id: String(i.id),
      email: (i.email as string | null) ?? null,
      name: String(i.name ?? ''),
      status: String(i.status ?? ''),
      errorMessage: (i.errorMessage as string | null) ?? null,
      errorReason: (i.errorReason as string | null) ?? null,
      upstreamAccountId: (i.accountId as string | null) ?? null,
      planType: String(i.planTypeDisplay ?? ''),
      outboundProxyId: (i.outboundProxyId as string | null) ?? null,
      enabled: Boolean(i.enabled),
      hasRefreshToken: Boolean(i.hasRefreshToken),
      addedAt: String(i.addedAt ?? ''),
    }))
    return { items, page: data.page ?? { page: 1, pageSize: items.length, total: items.length, totalPages: 1 } }
  }

  /** 读取 cpr 的全部账号（自动翻页，只读）。 */
  async listAllAccounts(): Promise<CprAccount[]> {
    const out: CprAccount[] = []
    for (let page = 1; page <= 50; page += 1) {
      const r = await this.listAccounts({ page, pageSize: 100 })
      out.push(...r.items)
      if (page >= r.page.totalPages || r.items.length === 0) break
    }
    return out
  }

  /** 列出 cpr 的账号分组（只读）。 */
  async listGroups(): Promise<CprGroup[]> {
    const { status, body } = await this.call('/api/admin/account-groups/options')
    if (status !== 200) throw new Error(`查询 cpr 分组失败：HTTP ${status} ${scrub(body.message ?? '')}`)
    const items = ((body.data ?? {}) as { items?: Record<string, unknown>[] }).items ?? []
    return items.map((i) => ({
      id: String(i.id),
      name: String(i.name ?? ''),
      enabled: Boolean(i.enabled),
      color: String(i.color ?? ''),
    }))
  }

  /** 列出 cpr 的全部出口代理（自动翻页，只读；含 endpoint，不含代理账号密码）。 */
  async listProxies(): Promise<CprProxy[]> {
    const out: CprProxy[] = []
    for (let page = 1; page <= 50; page += 1) {
      const { status, body } = await this.call(`/api/admin/proxies?page=${page}&pageSize=200`)
      if (status !== 200) throw new Error(`查询 cpr 代理失败：HTTP ${status} ${scrub(body.message ?? '')}`)
      const data = (body.data ?? {}) as { items?: Record<string, unknown>[]; page?: { totalPages?: number } }
      for (const i of data.items ?? []) {
        out.push({
          id: String(i.id),
          name: String(i.name ?? ''),
          endpoint: String(i.endpoint ?? ''),
          enabled: Boolean(i.enabled),
          accountCount: Number(i.accountCount ?? 0),
        })
      }
      if (page >= (data.page?.totalPages ?? 1)) break
    }
    return out
  }

  /** 批量删除 cpr 账号（不可恢复）。失败时抛出异常。 */
  async deleteAccounts(accountIds: string[]): Promise<void> {
    if (accountIds.length === 0) return
    const { status, body } = await this.call('/api/admin/accounts/delete', {
      method: 'POST',
      body: JSON.stringify({ provider: 'openai', accountIds }),
    })
    if (status !== 200) throw new Error(`删除 cpr 账号失败：HTTP ${status} ${scrub(body.message ?? '')}`)
  }

  /** 按邮箱在 cpr 账号目录中查找；找到返回 cpr 账号 ID，否则 null。 */
  async findAccountByEmail(email: string): Promise<string | null> {
    const { status, body } = await this.call(
      `/api/admin/accounts?search=${encodeURIComponent(email)}&pageSize=50`,
    )
    if (status !== 200) throw new Error(`查询 cpr 账号失败：HTTP ${status}`)
    const items = ((body.data ?? {}) as { items?: { id?: string; email?: string | null }[] }).items ?? []
    const hit = items.find((i) => i.email?.toLowerCase() === email.toLowerCase())
    return hit?.id ?? null
  }
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
