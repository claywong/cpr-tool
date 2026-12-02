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
  async importRefreshToken(rt: string): Promise<ImportOutcome> {
    const payload = JSON.stringify({ provider: 'openai', data: { accounts: [{ refreshToken: rt }] } })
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
