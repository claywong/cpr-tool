import { CANDY_MODEL, CANDY_PROMPT, parseCandy, type CandyResult, type QualityVerdict } from './quality-check'
import { scrub } from '../lib/mask'

/**
 * sub2api 管理接口客户端（认证头 x-api-key，响应信封 { code, message, data }，code=0 表示成功）。
 * - 导入：POST /api/v1/admin/accounts/data（sub2api-data 格式，与转换站导出格式一致）。
 * - 同邮箱可有多个账号（每个工作空间一条）。
 * @author wangzhong
 */
export type ImportOutcome =
  | { kind: 'ok'; created: number }
  | { kind: 'rejected'; message: string }
  | { kind: 'unknown'; message: string }

export interface Sub2apiClientOptions {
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

/** 一个用量窗口的快照：来自 sub2api 账号 extra 里的 codex_*_used_percent / codex_*_reset_at。 */
export interface UsageWindow {
  /** 已用百分比（0–100） */
  percent: number
  /** 窗口重置时间；没有时为 null */
  resetAt: string | null
}

/** 账号的 5 小时窗口与周（7 天）窗口使用率快照；sub2api 没有返回的窗口为 null。 */
export interface AccountUsage {
  fiveHour: UsageWindow | null
  sevenDay: UsageWindow | null
  /** 快照更新时间（codex_usage_updated_at） */
  updatedAt: string | null
}

export interface Sub2apiAccount {
  id: string
  /** 来自 credentials.email / extra.email，缺失时回退到账号名 */
  email: string | null
  name: string
  /** sub2api 状态：active / inactive / error */
  status: string
  errorMessage: string | null
  /** 由 error_message 归类得到，见 classifyError */
  errorReason: string | null
  /** 上游工作空间 ID（ChatGPT account id） */
  upstreamAccountId: string | null
  planType: string
  /** 账号绑定的代理 ID；未绑定为 null */
  outboundProxyId: string | null
  /** 账号所在分组；未分组为空数组 */
  groups: Sub2apiAccountGroup[]
  enabled: boolean
  /** 调度开关；false 即 sub2api 里的「暂停」（与 status 无关） */
  schedulable: boolean
  /** 调度优先级，数值越小越优先；接口未返回时为 null */
  priority: number | null
  /** 并发上限（总数）；接口未返回时为 null */
  concurrency: number | null
  /** 当前正在使用的并发数；接口未返回时为 null */
  currentConcurrency: number | null
  /** 5h / 周限使用率快照；sub2api 没有返回任何窗口时为 null */
  usage: AccountUsage | null
  hasRefreshToken: boolean
  addedAt: string
}

export interface Sub2apiAccountPage {
  items: Sub2apiAccount[]
  page: { page: number; pageSize: number; total: number; totalPages: number }
}

/** 账号的降智检测情况：来自 sub2api 的性能汇总与质量检测计划。 */
export interface Sub2apiDegradation {
  /** 窗口内降智百分比（0–100）；没有采样时为 null */
  percent: number | null
  /** 窗口内参与统计的探测轮数 */
  samples: number
  /** 是否被性能规则暂停 */
  paused: boolean
  /** 是否有启用的质量检测计划 */
  planEnabled: boolean
}

export interface Sub2apiGroup {
  id: string
  name: string
  enabled: boolean
  platform: string
}

/** 账号所属的一个分组。 */
export interface Sub2apiAccountGroup {
  id: string
  name: string
  platform: string
}

export interface Sub2apiProxy {
  id: string
  name: string
  /** 形如 scheme://host:port，不含账号密码 */
  endpoint: string
  enabled: boolean
  accountCount: number
}

/** 带登录凭据的代理，只在内存中用于拼接转换站的代理池。 */
export interface Sub2apiProxyWithAuth extends Sub2apiProxy {
  url: string
}

/** 转换站导出的 sub2api-data 账号条目（只声明用到的字段）。 */
export interface DataAccount {
  name: string
  platform: string
  type: string
  credentials: Record<string, unknown>
  extra?: Record<string, unknown>
  concurrency?: number
  priority?: number
  rate_multiplier?: number
  [key: string]: unknown
}

export interface ImportExtras {
  groupIds?: string[]
  concurrency?: number | null
  priority?: number | null
  /** 账号计费倍率；null 或缺省表示沿用转换站的值 */
  rateMultiplier?: number | null
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const API = '/api/v1/admin'

/** 把 error_message 归类为守护使用的原因。无法归类返回 'other'。 */
export function classifyError(message: string | null | undefined): string | null {
  if (!message) return null
  const m = message.toLowerCase()
  if (/banned|suspended|deactivated|account_deactivated/.test(m)) return 'account_banned'
  if (/verif|phone/.test(m)) return 'account_unverified'
  if (/token.*expired|expired.*token|access_token_expired/.test(m)) return 'access_token_expired'
  if (/revoked|invalidated|invalid_grant|refresh.*fail|401|unauthorized|credential/.test(m)) return 'credential_invalid'
  return 'other'
}

const CANDY_TIMEOUT_MS = 180_000

/**
 * 本轮把账号隔离了（或账号已在隔离中）的 quality_action。
 * 其余动作（passed、inconclusive、failure_counted 等）没有改变账号状态，单个回答答错不算降智。
 */
const QUARANTINE_ACTIONS = new Set(['groups_removed', 'scheduling_disabled', 'models_isolated', 'already_quarantined'])

export interface QualityRecord {
  /** 检测开始时间，毫秒时间戳 */
  at: number
  degraded: boolean
}

export class Sub2apiClient {
  private readonly timeoutMs: number
  private readonly retries: number
  private readonly backoffMs: number
  private readonly fetchImpl: typeof fetch

  constructor(
    private readonly baseUrl: string,
    private readonly adminKey: string,
    opts: Sub2apiClientOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 60_000
    this.retries = opts.retries ?? 3
    this.backoffMs = opts.backoffMs ?? 1000
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  private async call(path: string, init: RequestInit = {}): Promise<{ status: number; body: Envelope }> {
    const res = await this.fetchImpl(`${this.baseUrl}${API}${path}`, {
      ...init,
      headers: { 'x-api-key': this.adminKey, 'content-type': 'application/json', ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    const body = (await res.json().catch(() => ({}))) as Envelope
    return { status: res.status, body }
  }

  /** 成功：HTTP 2xx 且 code 为 0 或缺省。 */
  private static ok(r: { status: number; body: Envelope }): boolean {
    return r.status >= 200 && r.status < 300 && (r.body?.code === undefined || r.body.code === 0)
  }

  private async mustCall(path: string, what: string, init: RequestInit = {}): Promise<Envelope> {
    const r = await this.call(path, init)
    if (!Sub2apiClient.ok(r)) throw new Error(`${what}失败：HTTP ${r.status} ${scrub(r.body?.message ?? '')}`)
    return r.body
  }

  /** 检查 sub2api 连通性与管理密钥是否有效。 */
  async ping(): Promise<{ ok: boolean; message: string }> {
    try {
      const r = await this.call('/accounts?page=1&page_size=1&platform=openai')
      if (Sub2apiClient.ok(r)) return { ok: true, message: 'OK' }
      return { ok: false, message: `HTTP ${r.status}：${scrub(r.body.message ?? '请求失败')}` }
    } catch (e) {
      return { ok: false, message: `无法连接 sub2api：${scrub(errMessage(e))}` }
    }
  }

  /**
   * 导入一批账号（sub2api-data 格式）。
   * - 成功：ok。
   * - 429 / 5xx：退避重试，仍失败按 rejected 返回。
   * - 网络错误、超时：unknown，由调用方先核对账号目录。
   * - 其他 4xx 或 account_failed > 0：rejected。
   */
  async importAccounts(accounts: DataAccount[], extras: ImportExtras = {}): Promise<ImportOutcome> {
    const payload = JSON.stringify({
      data: { type: 'sub2api-data', version: 1, exported_at: new Date().toISOString(), proxies: [], accounts },
      group_ids: (extras.groupIds ?? []).map(Number),
      skip_default_group_bind: true,
    })
    let lastMessage = ''
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      if (attempt > 0) await sleep(this.backoffMs * 2 ** (attempt - 1))
      let res: { status: number; body: Envelope }
      try {
        res = await this.call('/accounts/data', { method: 'POST', body: payload })
      } catch (e) {
        return { kind: 'unknown', message: `请求 sub2api 失败：${scrub(errMessage(e))}` }
      }
      const { status, body } = res
      const message = scrub(body.message ?? `HTTP ${status}`)
      if (Sub2apiClient.ok(res)) {
        const data = (body.data ?? {}) as { account_created?: number; account_failed?: number; errors?: { message?: string }[] }
        if ((data.account_failed ?? 0) > 0) {
          const why = (data.errors ?? []).map((e) => e.message).filter(Boolean).join('；')
          return { kind: 'rejected', message: scrub(`sub2api 拒绝了 ${data.account_failed} 个账号：${why || '原因未返回'}`) }
        }
        return { kind: 'ok', created: data.account_created ?? 0 }
      }
      if (status === 429 || status >= 500) {
        lastMessage = message
        continue
      }
      return { kind: 'rejected', message }
    }
    return { kind: 'rejected', message: lastMessage || 'sub2api 暂不可用' }
  }

  /** 分页列出 sub2api 中的 openai oauth 账号（只读，不含令牌）。 */
  async listAccounts(opts: {
    page?: number
    pageSize?: number
    search?: string
    status?: string
    /** 排序字段：priority（优先级）或 created_at（添加时间）；缺省按 sub2api 默认（名称） */
    sortBy?: 'priority' | 'created_at'
    sortOrder?: 'asc' | 'desc'
  }): Promise<Sub2apiAccountPage> {
    const q = new URLSearchParams({
      platform: 'openai',
      type: 'oauth',
      page: String(opts.page ?? 1),
      page_size: String(opts.pageSize ?? 50),
    })
    if (opts.search) q.set('search', opts.search)
    if (opts.status) q.set('status', opts.status)
    if (opts.sortBy) {
      q.set('sort_by', opts.sortBy)
      q.set('sort_order', opts.sortOrder === 'desc' ? 'desc' : 'asc')
    }
    const body = await this.mustCall(`/accounts?${q}`, '查询 sub2api 账号')
    const data = (body.data ?? {}) as { items?: Record<string, unknown>[]; total?: number; page?: number; page_size?: number; pages?: number }
    const items = (data.items ?? []).map(toAccount)
    return {
      items,
      page: {
        page: data.page ?? 1,
        pageSize: data.page_size ?? items.length,
        total: data.total ?? items.length,
        totalPages: data.pages ?? 1,
      },
    }
  }

  /** 读取 sub2api 的全部 openai oauth 账号（自动翻页，只读）。 */
  async listAllAccounts(): Promise<Sub2apiAccount[]> {
    const out: Sub2apiAccount[] = []
    for (let page = 1; page <= 100; page += 1) {
      const r = await this.listAccounts({ page, pageSize: 100 })
      out.push(...r.items)
      if (page >= r.page.totalPages || r.items.length === 0) break
    }
    return out
  }

  /** 按邮箱查账号：同邮箱每个工作空间一条。 */
  async findAccountsByEmail(email: string): Promise<Sub2apiAccount[]> {
    const page = await this.listAccounts({ search: email, pageSize: 100 })
    return page.items.filter((i) => i.email?.toLowerCase() === email.toLowerCase())
  }

  /** 列出 sub2api 的 openai 分组（只读）。 */
  async listGroups(): Promise<Sub2apiGroup[]> {
    const body = await this.mustCall('/groups/all', '查询 sub2api 分组')
    const items = (Array.isArray(body.data) ? body.data : []) as Record<string, unknown>[]
    return items
      .filter((g) => g.platform === 'openai')
      .map((g) => ({
        id: String(g.id),
        name: String(g.name ?? ''),
        enabled: g.status === 'active',
        platform: String(g.platform),
      }))
  }

  /** 列出全部代理（含绑定账号数，不含代理账号密码）。 */
  async listProxies(): Promise<Sub2apiProxy[]> {
    const body = await this.mustCall('/proxies/all?with_count=true', '查询 sub2api 代理')
    const items = (Array.isArray(body.data) ? body.data : []) as Record<string, unknown>[]
    return items.map((i) => ({
      id: String(i.id),
      name: String(i.name ?? ''),
      endpoint: `${i.protocol}://${i.host}:${i.port}`,
      enabled: i.status === 'active',
      accountCount: Number(i.account_count ?? 0),
    }))
  }

  /**
   * 拉取名称以 prefix 开头且启用的代理，返回带登录信息的完整 URL（只在内存使用）。
   * 代理密码来自 /proxies/all，不得写入日志。
   */
  async listProxiesWithAuth(prefix: string): Promise<Sub2apiProxyWithAuth[]> {
    const body = await this.mustCall('/proxies/all', '查询 sub2api 代理')
    const items = (Array.isArray(body.data) ? body.data : []) as Record<string, unknown>[]
    return items
      .filter((i) => String(i.name ?? '').startsWith(prefix) && i.status === 'active')
      .map((i) => {
        const auth = i.username ? `${encodeURIComponent(String(i.username))}:${encodeURIComponent(String(i.password ?? ''))}@` : ''
        return {
          id: String(i.id),
          name: String(i.name),
          endpoint: `${i.protocol}://${i.host}:${i.port}`,
          enabled: true,
          accountCount: 0,
          url: `${i.protocol}://${auth}${i.host}:${i.port}`,
        }
      })
  }

  /**
   * 读取一批账号的降智检测情况（性能汇总 + 是否有启用的质量检测计划），key 是账号 ID。
   * 一次最多查 100 个账号；性能接口失败时抛出异常，调用方可忽略（降智列只是附加信息）。
   * 质量计划接口失败时只当作「没有计划」。
   */
  async getDegradation(accountIds: string[]): Promise<Map<string, Sub2apiDegradation>> {
    const out = new Map<string, Sub2apiDegradation>()
    if (accountIds.length === 0) return out
    const [perf, plans] = await Promise.all([
      this.mustCall('/accounts/performance', '查询 sub2api 性能指标', {
        method: 'POST',
        body: JSON.stringify({ account_ids: accountIds.slice(0, 100).map(Number) }),
      }),
      this.call('/account-quality-plans').catch(() => null),
    ])
    // 质量计划接口直接返回数组（没有信封）
    const planned = new Set<string>()
    const raw = plans && plans.status === 200 ? (plans.body as unknown) : null
    const list = (Array.isArray(raw) ? raw : []) as { account_id?: number; enabled?: boolean }[]
    for (const p of list) if (p.enabled && p.account_id !== undefined) planned.add(String(p.account_id))
    const data = perf.data
    const items = (Array.isArray(data) ? data : Object.values((data ?? {}) as Record<string, unknown>)) as Record<string, unknown>[]
    for (const i of items) {
      const id = String(i.account_id)
      out.set(id, {
        percent: typeof i.degradation_percent === 'number' ? i.degradation_percent : null,
        samples: Number(i.quality_samples ?? 0),
        paused: Boolean(i.paused),
        planEnabled: planned.has(id),
      })
    }
    return out
  }

  /**
   * 批量删除 sub2api 账号（不可恢复）。接口对部分失败也返回 HTTP 200，所以要读 errors：
   * 「account not found」（账号已不存在）视为成功；其余失败抛出异常，并写明失败的账号 ID。
   */
  async deleteAccounts(accountIds: string[]): Promise<void> {
    if (accountIds.length === 0) return
    const body = await this.mustCall('/accounts/batch-delete', '删除 sub2api 账号', {
      method: 'POST',
      body: JSON.stringify({ account_ids: accountIds.map(Number) }),
    })
    const errors = ((body.data ?? {}) as { errors?: { account_id?: number; error?: string }[] }).errors ?? []
    const real = errors.filter((e) => !/not found/i.test(e.error ?? ''))
    if (real.length > 0) {
      const detail = real.slice(0, 3).map((e) => `#${e.account_id}：${scrub(e.error ?? '未知错误')}`).join('；')
      throw new Error(`删除 sub2api 账号失败 ${real.length} 个（${detail}）`)
    }
  }

  /** 给一批账号设置代理。失败时抛出异常。 */
  async setProxy(accountIds: string[], proxyId: string): Promise<void> {
    if (accountIds.length === 0) return
    await this.mustCall('/accounts/bulk-update', '设置账号代理', {
      method: 'POST',
      body: JSON.stringify({ account_ids: accountIds.map(Number), proxy_id: Number(proxyId) }),
    })
  }

  /** 开启账号的 WS mode ctx_pool 和读取视频原声。批量接口部分失败也返回 HTTP 200，所以要读 failed。 */
  async enableWsAndAudio(accountIds: string[]): Promise<void> {
    if (accountIds.length === 0) return
    const body = await this.mustCall('/accounts/bulk-update', '开启 WS 与视频原声', {
      method: 'POST',
      body: JSON.stringify({
        account_ids: accountIds.map(Number),
        extra: {
          openai_oauth_responses_websockets_v2_mode: 'ctx_pool',
          openai_oauth_responses_websockets_v2_enabled: true,
          codex_video_read_audio: true,
        },
      }),
    })
    const failed = (body.data as { failed?: number } | undefined)?.failed ?? 0
    if (failed > 0) throw new Error(`开启 WS 与视频原声失败 ${failed} 个账号`)
  }

  /**
   * 把账号设为「按请求分散」出口：同一账号的不同逻辑请求走所选代理中在途请求较少的一个。
   * 只对 OpenAI OAuth 账号有效；代理必须启用且未过期。批量接口部分失败也返回 HTTP 200，所以要读 failed。
   */
  async setRequestProxies(accountIds: string[], proxyIds: string[]): Promise<void> {
    if (accountIds.length === 0) return
    const body = await this.mustCall('/accounts/bulk-update', '设置按请求分散代理', {
      method: 'POST',
      body: JSON.stringify({
        account_ids: accountIds.map(Number),
        extra: { openai_proxy_mode: 'request', openai_proxy_ids: proxyIds.map(Number) },
      }),
    })
    const data = (body.data ?? {}) as { failed?: number; results?: { account_id?: number; success?: boolean; error?: string }[] }
    if ((data.failed ?? 0) > 0) {
      const why = (data.results ?? []).filter((r) => r.success === false).map((r) => `${r.account_id}：${r.error ?? '原因未返回'}`).join('；')
      throw new Error(`设置按请求分散代理失败：${scrub(why)}`)
    }
  }

  /**
   * 向上游查询账号支持的全部模型（等同管理后台的「同步上游支持的模型」）。
   * 上游没有返回模型列表，或返回的是配置兜底值时抛出异常。
   */
  async syncUpstreamModels(accountId: string): Promise<string[]> {
    const body = await this.mustCall(`/accounts/${accountId}/models/sync-upstream`, '同步上游模型', { method: 'POST' })
    const data = (body.data ?? {}) as { models?: unknown; discovery_source?: string }
    if (data.discovery_source === 'configured_fallback') throw new Error('同步上游模型失败：上游模型列表不可用')
    const models = Array.isArray(data.models) ? data.models.map((m) => String(m).trim()).filter(Boolean) : []
    if (models.length === 0) throw new Error('同步上游模型失败：上游没有返回模型')
    return [...new Set(models)]
  }

  /**
   * 把账号登记到 sub2api「凭证运营」（token-guard-v2）：加密保存登录邮箱、密码与 2FA 密钥，
   * 并开启巡检与自动重登。账号已登记时是更新。sub2api 未初始化凭据加密时失败。
   */
  async enrollCredentialOps(accountId: string, login: { email: string; password: string; mfaSecret: string }): Promise<void> {
    await this.mustCall('/account-ops/token-guard-v2/accounts', '登记凭证运营', {
      method: 'POST',
      body: JSON.stringify({
        account_id: Number(accountId), login_email: login.email, credential_mode: 'password_totp', proxy_source: 'account',
        password: login.password, totp_secret: login.mfaSecret, enabled: true, auto_relogin_enabled: true,
      }),
    })
  }

  /** 把一批账号的模型白名单整体设为 models（每个模型映射到自身）。其他凭据字段不变。 */
  async setModelMapping(accountIds: string[], models: string[]): Promise<void> {
    if (accountIds.length === 0) return
    const model_mapping = Object.fromEntries(models.map((m) => [m, m]))
    await this.mustCall('/accounts/bulk-update', '设置账号模型', {
      method: 'POST',
      body: JSON.stringify({ account_ids: accountIds.map(Number), credentials: { model_mapping } }),
    })
  }

  /**
   * 读取全部平台、全部账号所属的分组（只读，自动翻页），key 是账号 ID。
   * 运维接口只给每个账号一个展示分组，看板按分组汇总时需要完整的归属。
   */
  async listAccountGroups(): Promise<Map<string, Sub2apiAccountGroup[]>> {
    const out = new Map<string, Sub2apiAccountGroup[]>()
    for (let page = 1; page <= 100; page += 1) {
      const body = await this.mustCall(`/accounts?page=${page}&page_size=100`, '查询 sub2api 账号分组')
      const data = (body.data ?? {}) as { items?: Record<string, unknown>[]; pages?: number }
      const items = data.items ?? []
      for (const i of items) {
        out.set(String(i.id), toAccountGroups(i))
      }
      if (page >= (data.pages ?? 1) || items.length === 0) break
    }
    return out
  }

  /**
   * 读取一批账号最近窗口内的性能统计（平均 TTFT、token 速度、上游错误），key 是账号 ID。
   * 接口一次最多 100 个账号，这里按 100 个一批并行请求。接口是 POST，但只读。失败时抛出异常。
   */
  async getAccountPerformance(accountIds: string[]): Promise<Map<string, Record<string, unknown>>> {
    const out = new Map<string, Record<string, unknown>>()
    const batches: string[][] = []
    for (let i = 0; i < accountIds.length; i += 100) batches.push(accountIds.slice(i, i + 100))
    const bodies = await Promise.all(batches.map((ids) => this.mustCall('/accounts/performance', '查询 sub2api 账号性能', {
      method: 'POST',
      body: JSON.stringify({ account_ids: ids.map(Number) }),
    })))
    for (const body of bodies) {
      const data = body.data
      const items = (Array.isArray(data) ? data : Object.values((data ?? {}) as Record<string, unknown>)) as Record<string, unknown>[]
      for (const i of items) out.set(String(i.account_id), i)
    }
    return out
  }

  private async qualityPlans() {
    const plans = (await this.mustCall('/account-quality-plans', '查询质量计划')) as unknown as {
      id: number
      enabled: boolean
      account_id: number
      pelican_config?: { quality?: unknown; rule_name?: string }
      model_id: string
      cron_expression: string
      max_results: number
      auto_recover: boolean
    }[]
    if (!Array.isArray(plans)) throw Error('质量计划格式错误')
    return plans
  }

  /** 账号在 since 之后完成的质量检测记录。回答「答案不符」且本轮隔离了账号才算降智，上游报错不算。 */
  async qualityRecords(account: string, since: number): Promise<QualityRecord[]> {
    const plans = (await this.qualityPlans()).filter((p) => String(p.account_id) === account && p.pelican_config?.quality)
    const records: QualityRecord[] = []
    for (const p of plans) {
      const body = (await this.mustCall(`/scheduled-test-plans/${p.id}/results?limit=20`, '查询检测结果')) as unknown
      const rows = (Array.isArray(body) ? body : (body as { data?: unknown }).data) as Record<string, string>[] | undefined
      if (!Array.isArray(rows)) throw Error('检测结果格式错误')
      for (const r of rows) {
        const at = Date.parse(r.started_at)
        if (!(at >= since)) continue
        const degraded = r.status === 'failed' && r.error_message === 'answer_mismatch' && QUARANTINE_ACTIONS.has(r.quality_action)
        records.push({ at, degraded })
      }
    }
    return records.sort((a, b) => b.at - a.at)
  }

  async qualitySources() {
    return (await this.qualityPlans())
      .filter((p) => p.enabled && p.pelican_config?.quality)
      .map((p) => ({ id: p.id, name: p.pelican_config?.rule_name || '质量计划', account: p.account_id }))
  }

  /** 账号缺少长期监控计划时复制指定计划；不触发检测。质量接口使用裸 JSON。 */
  async ensureQualityPlan(account: string, template: number): Promise<void> {
    const plans = await this.qualityPlans()
    if (plans.some((p) => p.enabled && String(p.account_id) === account)) return
    const source = plans.find((p) => p.enabled && p.id === template)
    if (!source?.pelican_config?.quality || plans.some((p) => String(p.account_id) === account))
      throw Error('没有可用质量计划')
    const { pelican_config, model_id, cron_expression, max_results, auto_recover } = source
    const created = (await this.mustCall('/scheduled-test-plans', '创建质量计划', {
      method: 'POST',
      body: JSON.stringify({
        account_id: Number(account),
        enabled: true,
        pelican_config,
        model_id,
        cron_expression,
        max_results,
        auto_recover,
      }),
    })) as unknown as { account_id: number }
    if (String(created.account_id) !== account) throw Error('计划归属异常')
  }

  /** 立即检测一个账号：先跑探针，满血后再测糖果题。两个接口都不执行降智处置。 */
  async checkQuality(account: string): Promise<QualityVerdict> {
    const probe = await this.mustCall(`/accounts/${account}/state-probe`, '探针测试', { method: 'POST', body: '{}' })
    const verdict = (probe.data as { verdict?: string } | undefined)?.verdict
    if (verdict === 'degraded') return 'fail'
    if (verdict !== 'healthy') return 'unknown'
    return (await this.candyTest(account)).verdict
  }

  /** 只跑糖果题，返回判定和原始回答。 */
  async candyTest(account: string): Promise<CandyResult> {
    const res = await this.fetchImpl(`${this.baseUrl}${API}/accounts/${account}/pelican-test`, {
      method: 'POST',
      headers: { 'x-api-key': this.adminKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model_id: CANDY_MODEL, prompt: CANDY_PROMPT, prompt_mode: 'custom', mode: 'default', reasoning_effort: 'medium' }),
      signal: AbortSignal.timeout(CANDY_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`题目测试失败：HTTP ${res.status}`)
    return parseCandy(await res.text())
  }
  /**
   * 等账号的质量计划出现后，立即触发一次检测，返回触发的计划数。
   * 计划由 sub2api 的检测模板每分钟同步创建，首次检测要等 cron 的下一个时间点，所以这里主动触发。
   * 只触发账号已有的计划，不创建计划；等待超时没有计划时返回 0。
   */
  async runQualityWhenPlanned(account: string, opts: { waitMs: number; pollMs: number }): Promise<number> {
    const deadline = Date.now() + opts.waitMs
    for (;;) {
      const mine = (await this.qualityPlans().catch(() => [])).filter(
        (p) => p.enabled && String(p.account_id) === account && p.pelican_config?.quality,
      )
      if (mine.length > 0) {
        let queued = 0
        for (const p of mine) {
          const ack = await this.mustCall('/account-quality-plans/' + p.id + '/run', '触发检测', { method: 'POST' })
          if (ack.message === 'queued') queued++
        }
        return queued
      }
      if (Date.now() + opts.pollMs > deadline) return 0
      await new Promise((r) => setTimeout(r, opts.pollMs).unref())
    }
  }

  /** 读取一个只读的运维监控接口（GET /ops/<path>），返回 data 字段。失败时抛出异常。 */
  async getOps(path: string): Promise<unknown> {
    const body = await this.mustCall(`/ops/${path}`, '查询 sub2api 监控数据')
    return body.data ?? null
  }

  /** 打开或暂停账号的调度。 */
  async setSchedulable(accountId: string, schedulable: boolean): Promise<void> {
    await this.mustCall(`/accounts/${accountId}/schedulable`, '修改 sub2api 账号调度', { method: 'POST', body: JSON.stringify({ schedulable }) })
  }

  /** 只修改账号的并发上限。 */
  async setConcurrency(accountId: string, concurrency: number): Promise<void> {
    await this.mustCall(`/accounts/${accountId}`, '修改 sub2api 账号并发', { method: 'PUT', body: JSON.stringify({ concurrency }) })
  }

  /** 用新凭据更新已有账号，并恢复为 active、清除错误状态。失败时抛出异常。 */
  async refreshCredentials(accountId: string, credentials: Record<string, unknown>): Promise<void> {
    await this.mustCall(`/accounts/${accountId}`, '更新 sub2api 账号凭据', {
      method: 'PUT',
      body: JSON.stringify({ credentials, status: 'active' }),
    })
    // 清除错误状态：账号本来就没有错误时，该接口失败不影响结果
    await this.call(`/accounts/${accountId}/clear-error`, { method: 'POST' }).catch(() => undefined)
  }
}

function toAccountGroups(i: Record<string, unknown>): Sub2apiAccountGroup[] {
  const groups = (Array.isArray(i.groups) ? i.groups : []) as Record<string, unknown>[]
  return groups.map((g) => ({ id: String(g.id), name: String(g.name ?? ''), platform: String(g.platform ?? '') }))
}

function toAccount(i: Record<string, unknown>): Sub2apiAccount {
  const cred = (i.credentials ?? {}) as Record<string, unknown>
  const extra = (i.extra ?? {}) as Record<string, unknown>
  const status = String(i.status ?? '')
  const errorMessage = (i.error_message as string | null) || null
  const email = (cred.email as string) || (extra.email as string) || (i.name as string) || null
  return {
    id: String(i.id),
    email,
    name: String(i.name ?? ''),
    status,
    errorMessage,
    errorReason: status === 'error' ? classifyError(errorMessage) : null,
    upstreamAccountId: (cred.chatgpt_account_id as string) || (extra.workspace_id as string) || null,
    planType: String(cred.plan_type ?? ''),
    outboundProxyId: i.proxy_id === null || i.proxy_id === undefined ? null : String(i.proxy_id),
    groups: toAccountGroups(i),
    enabled: status === 'active' && i.schedulable !== false,
    schedulable: i.schedulable !== false,
    priority: typeof i.priority === 'number' ? i.priority : null,
    concurrency: typeof i.concurrency === 'number' ? i.concurrency : null,
    currentConcurrency: typeof i.current_concurrency === 'number' ? i.current_concurrency : null,
    usage: toUsage(extra),
    hasRefreshToken: Boolean((i.credentials_status as { has_refresh_token?: boolean } | undefined)?.has_refresh_token),
    addedAt: String(i.created_at ?? ''),
  }
}

function toUsageWindow(extra: Record<string, unknown>, key: '5h' | '7d'): UsageWindow | null {
  const percent = extra[`codex_${key}_used_percent`]
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null
  const resetAt = extra[`codex_${key}_reset_at`]
  return { percent, resetAt: typeof resetAt === 'string' && resetAt ? resetAt : null }
}

function toUsage(extra: Record<string, unknown>): AccountUsage | null {
  const fiveHour = toUsageWindow(extra, '5h')
  const sevenDay = toUsageWindow(extra, '7d')
  if (!fiveHour && !sevenDay) return null
  const updated = extra.codex_usage_updated_at
  return { fiveHour, sevenDay, updatedAt: typeof updated === 'string' && updated ? updated : null }
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
