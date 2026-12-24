import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * sub2api 管理接口桩：校验 x-api-key，模拟账号列表 / 导入 / 更新 / 删除 / 批量设置代理 / 分组 / 代理接口。
 * 信封格式 { code: 0, message: 'success', data }；全部为占位数据。
 * @author wangzhong
 */
export interface FakeAccount {
  id: number
  name: string
  status: string
  error_message: string
  proxy_id: number | null
  schedulable: boolean
  priority: number
  concurrency: number
  rate_multiplier: number
  current_concurrency: number
  credentials: Record<string, unknown>
  extra: Record<string, unknown>
  group_ids: number[]
  created_at: string
}

export interface FakeProxy {
  id: number
  name: string
  protocol: string
  host: string
  port: number
  username?: string
  password?: string
  status: 'active' | 'inactive'
  /** 不属于桩里账号的「历史绑定数」，用来控制最少使用策略 */
  extraCount: number
}

export interface FakeSub2api {
  url: string
  accounts: FakeAccount[]
  proxies: FakeProxy[]
  /** 每次 POST /accounts/data 的完整请求体 */
  importBodies: Record<string, unknown>[]
  /** 每次 PUT /accounts/:id 的 id 与请求体 */
  updates: { id: number; body: Record<string, unknown> }[]
  /** 每次 bulk-update 的请求体 */
  bulkUpdates: { account_ids: number[]; proxy_id?: number; credentials?: Record<string, unknown>; extra?: Record<string, unknown> }[]
  /** 上游模型同步返回的模型；设为 null 时同步返回 502 */
  upstreamModels: string[] | null
  /** 每次 POST /account-ops/token-guard-v2/accounts 的请求体 */
  credentialOps: Record<string, unknown>[]
  /** 设为 true 时登记凭证运营返回 400（模拟未初始化凭据加密） */
  failCredentialOps: boolean
  /** 被批量删除的账号 ID */
  deleted: number[]
  /** 设为 true 时 batch-delete 返回 500 */
  failDelete: boolean
  /** 这些账号 ID 删除时返回 HTTP 200 但在 errors 里报失败 */
  deleteErrorIds: number[]
  /** POST /accounts/performance 返回的性能汇总，按账号 ID；缺省为无采样 */
  performance: Record<number, { degradation_percent?: number | null; quality_samples?: number; paused?: boolean; [k: string]: unknown }>
  /** GET /account-quality-plans 返回的计划 */
  qualityPlans: { id?: number; account_id: number; enabled: boolean; pelican_config?: { quality?: unknown } }[]
  /** POST /account-quality-plans/:id/run 触发过的计划 ID */
  qualityRuns: number[]
  /** 设为 true 时 /accounts/performance 返回 503 */
  failPerformance: boolean
  /**
   * 下一次导入的行为：ok 正常；reject 返回 400；partial 返回 200 但 account_failed=1；
   * unknown 断开连接（不回响应）。
   */
  nextImport: 'ok' | 'reject' | 'partial' | 'unknown'
  /** unknown 场景下，断开前是否已创建账号 */
  registerOnUnknown: boolean
  /** 导入接口还要返回多少次 500（之后恢复正常） */
  import500: number
  /** GET /ops/<key> 返回的 data，key 含查询串（例如 dashboard/snapshot-v2?time_range=1h）；缺少时返回 404 */
  ops: Record<string, unknown>
  /** 每次 GET /ops/* 的 key */
  opsCalls: string[]
  /** 向桩里放入一个 openai oauth 账号 */
  seed(email: string, opts?: SeedOptions): FakeAccount
  close(): Promise<void>
}

export interface SeedOptions {
  workspace?: string
  plan?: string
  proxyId?: number | null
  status?: string
  errorMessage?: string
  groupIds?: number[]
  priority?: number
  concurrency?: number
  currentConcurrency?: number
  createdAt?: string
}

export async function startFakeSub2api(adminKey: string): Promise<FakeSub2api> {
  const accounts: FakeAccount[] = []
  let nextId = 1
  const mkAccount = (email: string, opts: SeedOptions = {}): FakeAccount => {
    const acc: FakeAccount = {
      id: nextId++,
      name: email,
      status: opts.status ?? 'active',
      error_message: opts.errorMessage ?? '',
      proxy_id: opts.proxyId ?? null,
      schedulable: true,
      priority: opts.priority ?? 1,
      concurrency: opts.concurrency ?? 10,
      rate_multiplier: 1,
      current_concurrency: opts.currentConcurrency ?? 0,
      credentials: {
        email,
        plan_type: opts.plan ?? 'plus',
        chatgpt_account_id: opts.workspace ?? `ws_p_${email.split('@')[0]}`,
        refresh_token: 'old_refresh_placeholder',
      },
      extra: { email, workspace_id: opts.workspace ?? `ws_p_${email.split('@')[0]}` },
      group_ids: opts.groupIds ?? [],
      created_at: opts.createdAt ?? '2026-01-01T00:00:00+08:00',
    }
    accounts.push(acc)
    return acc
  }
  const state: FakeSub2api = {
    url: '',
    accounts,
    importBodies: [],
    updates: [],
    bulkUpdates: [],
    upstreamModels: ['m-a', 'm-b', 'm-c'],
    credentialOps: [],
    failCredentialOps: false,
    deleted: [],
    failDelete: false,
    deleteErrorIds: [],
    performance: {},
    qualityPlans: [],
    qualityRuns: [],
    failPerformance: false,
    nextImport: 'ok',
    registerOnUnknown: false,
    import500: 0,
    ops: {},
    opsCalls: [],
    proxies: [
      { id: 1, name: 'a', protocol: 'http', host: '10.0.0.1', port: 8001, status: 'active', extraCount: 3 },
      { id: 2, name: 'b', protocol: 'socks5', host: '10.0.0.2', port: 8002, status: 'active', extraCount: 1 },
      { id: 3, name: 'c', protocol: 'http', host: '10.0.0.3', port: 8003, status: 'inactive', extraCount: 0 },
      // ws_ 代理：登录代理池。绑定数设高，避免被「最少使用」策略选中
      { id: 11, name: 'ws_us1', protocol: 'socks5', host: '192.0.2.1', port: 1080, username: 'wsuser1', password: 'wspass1', status: 'active', extraCount: 50 },
      { id: 12, name: 'ws_us2', protocol: 'socks5', host: '192.0.2.2', port: 1081, username: 'wsuser2', password: 'wspass2', status: 'active', extraCount: 50 },
      { id: 13, name: 'ws_off', protocol: 'socks5', host: '192.0.2.3', port: 1082, username: 'wsuser3', password: 'wspass3', status: 'inactive', extraCount: 0 },
    ],
    seed: mkAccount,
    close: async () => undefined,
  }

  const readBody = (req: import('node:http').IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {}))
    })

  const server = createServer((req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const ok = (data: unknown) => send(200, { code: 0, message: 'success', data })
    if (req.headers['x-api-key'] !== adminKey) {
      return send(401, { code: 401, message: '管理 API Key 错误' })
    }
    const url = new URL(req.url ?? '/', 'http://x')
    const path = url.pathname.replace(/^\/api\/v1\/admin/, '')

    if (req.method === 'GET' && path.startsWith('/ops/')) {
      const key = path.slice('/ops/'.length) + url.search
      state.opsCalls.push(key)
      if (!(key in state.ops)) return send(404, { code: 404, message: 'ops 数据未准备' })
      return ok(state.ops[key])
    }
    if (req.method === 'POST' && path === '/accounts/performance') {
      void readBody(req).then((body) => {
        if (state.failPerformance) return send(503, { code: 503, message: 'Performance metrics unavailable' })
        const ids = (body.account_ids ?? []) as number[]
        const empty = { degradation_percent: null, quality_samples: 0, paused: false }
        ok(ids.map((id) => ({ account_id: id, ...empty, ...state.performance[id] })))
      })
      return
    }
    if (req.method === 'GET' && path === '/account-quality-plans') {
      // 真实接口直接返回数组，没有信封
      send(200, state.qualityPlans)
      return
    }
    const run = path.match(/^\/account-quality-plans\/(\d+)\/run$/)
    if (run && req.method === 'POST') {
      state.qualityRuns.push(Number(run[1]))
      return send(200, { message: 'queued' }) // 真实接口返回裸 JSON
    }
    if (req.method === 'GET' && path === '/groups/all') {
      return ok([
        { id: 2, name: 'codex', platform: 'openai', status: 'active' },
        { id: 7, name: 'codex_api', platform: 'openai', status: 'active' },
        { id: 9, name: 'claude', platform: 'anthropic', status: 'active' },
      ])
    }
    if (req.method === 'GET' && path === '/proxies/all') {
      const withCount = url.searchParams.get('with_count') === 'true'
      const items = state.proxies.map((p) => {
        const base: Record<string, unknown> = { id: p.id, name: p.name, protocol: p.protocol, host: p.host, port: p.port, status: p.status }
        if (withCount) {
          base.account_count = p.extraCount + accounts.filter((a) => a.proxy_id === p.id).length
        } else {
          if (p.username) base.username = p.username
          if (p.password) base.password = p.password
        }
        return base
      })
      return ok(items)
    }
    if (req.method === 'GET' && path === '/accounts') {
      const search = url.searchParams.get('search')?.toLowerCase()
      const status = url.searchParams.get('status')
      const page = Number(url.searchParams.get('page') ?? 1)
      const pageSize = Number(url.searchParams.get('page_size') ?? 20)
      const filtered = accounts.filter(
        (a) =>
          (!search || a.name.toLowerCase().includes(search) || String(a.credentials.email).toLowerCase().includes(search)) &&
          (!status || a.status === status),
      )
      // sort_by=priority 时按优先级排序（相同时按 ID），与 sub2api 的行为一致
      const sortBy = url.searchParams.get('sort_by')
      if (sortBy === 'priority' || sortBy === 'created_at') {
        const dir = url.searchParams.get('sort_order') === 'desc' ? -1 : 1
        const key = (a: FakeAccount): number | string => (sortBy === 'priority' ? a.priority : a.created_at)
        filtered.sort((x, y) => (key(x) < key(y) ? -dir : key(x) > key(y) ? dir : 0) || (dir === 1 ? x.id - y.id : y.id - x.id))
      }
      const items = filtered.slice((page - 1) * pageSize, page * pageSize).map(toDto)
      return ok({ items, total: filtered.length, page, page_size: pageSize, pages: Math.max(1, Math.ceil(filtered.length / pageSize)) })
    }
    const sched = path.match(/^\/accounts\/(\d+)\/schedulable$/)
    if (sched && req.method === 'POST') {
      void readBody(req).then((body) => {
        const acc = accounts.find((a) => a.id === Number(sched[1]))
        if (!acc) return send(404, { code: 404, message: '账号不存在' })
        acc.schedulable = body.schedulable === true
        ok(toDto(acc))
      })
      return
    }
    if (req.method === 'POST' && path === '/accounts/data') {
      void readBody(req).then((body) => {
        state.importBodies.push(body)
        const mode = state.nextImport
        state.nextImport = 'ok'
        if (state.import500 > 0) {
          state.import500 -= 1
          return send(500, { code: 500, message: '内部错误' })
        }
        if (mode === 'reject') return send(400, { code: 400, message: '请求参数不合法' })
        const data = body.data as { accounts: Record<string, unknown>[] }
        const groupIds = ((body.group_ids ?? []) as number[]).map(Number)
        const create = () => {
          for (const a of data.accounts) {
            const cred = a.credentials as Record<string, unknown>
            const acc = mkAccount(String(cred.email), { workspace: String(cred.chatgpt_account_id), plan: String(cred.plan_type), groupIds })
            acc.credentials = { ...cred }
            acc.rate_multiplier = typeof a.rate_multiplier === 'number' ? a.rate_multiplier : 1
            acc.extra = { ...((a.extra as Record<string, unknown>) ?? {}), email: cred.email, workspace_id: cred.chatgpt_account_id }
          }
        }
        if (mode === 'unknown') {
          if (state.registerOnUnknown) create()
          return void req.socket.destroy()
        }
        if (mode === 'partial') {
          return ok({ account_created: 0, account_failed: 1, errors: [{ kind: 'account', name: 'x', message: '凭据格式不合法' }] })
        }
        create()
        ok({ proxy_created: 0, proxy_reused: 0, proxy_failed: 0, account_created: data.accounts.length, account_failed: 0 })
      })
      return
    }
    if (req.method === 'POST' && path === '/accounts/batch-delete') {
      void readBody(req).then((body) => {
        const ids = (body.account_ids ?? []) as number[]
        if (ids.length === 0) return send(400, { code: 400, message: 'account_ids is required' })
        if (state.failDelete) return send(500, { code: 500, message: '内部错误' })
        const errors: { account_id: number; error: string }[] = []
        for (const id of ids) {
          const at = accounts.findIndex((a) => a.id === id)
          if (at >= 0) accounts.splice(at, 1)
          else errors.push({ account_id: id, error: 'account not found' })
          if (state.deleteErrorIds.includes(id)) errors.push({ account_id: id, error: 'delete forbidden' })
          state.deleted.push(id)
        }
        ok({ total: ids.length, success: ids.length - errors.length, failed: errors.length, errors })
      })
      return
    }
    if (req.method === 'POST' && path === '/accounts/bulk-update') {
      void readBody(req).then((body) => {
        const b = body as { account_ids: number[]; proxy_id?: number; credentials?: Record<string, unknown>; extra?: Record<string, unknown> }
        state.bulkUpdates.push(b)
        for (const a of accounts) {
          if (!b.account_ids.includes(a.id)) continue
          if (b.proxy_id !== undefined) a.proxy_id = b.proxy_id
          if (b.credentials) a.credentials = { ...a.credentials, ...b.credentials }
        }
        ok({ success: b.account_ids.length, failed: 0 })
      })
      return
    }
    if (path === '/account-ops/token-guard-v2/accounts' && req.method === 'POST') {
      void readBody(req).then((body) => {
        if (state.failCredentialOps) return send(400, { code: 400, message: 'credential encryption is not initialized' })
        state.credentialOps.push(body)
        send(201, { code: 0, message: 'success', data: { account_id: body.account_id } })
      })
      return
    }
    const sync = path.match(/^\/accounts\/(\d+)\/models\/sync-upstream$/)
    if (sync && req.method === 'POST') {
      if (!accounts.some((a) => a.id === Number(sync[1]))) return send(404, { code: 404, message: '账号不存在' })
      if (state.upstreamModels === null) return send(502, { code: 502, message: 'Failed to sync upstream models from upstream' })
      return ok({ models: state.upstreamModels, metadata: {}, discovery_source: 'upstream' })
    }
    const m = path.match(/^\/accounts\/(\d+)(\/clear-error)?$/)
    if (m && req.method === 'POST' && m[2]) {
      const acc = accounts.find((a) => a.id === Number(m[1]))
      if (!acc) return send(404, { code: 404, message: '账号不存在' })
      acc.error_message = ''
      return ok(toDto(acc))
    }
    if (m && req.method === 'PUT' && !m[2]) {
      void readBody(req).then((body) => {
        const acc = accounts.find((a) => a.id === Number(m[1]))
        if (!acc) return send(404, { code: 404, message: '账号不存在' })
        state.updates.push({ id: acc.id, body })
        if (body.credentials) acc.credentials = body.credentials as Record<string, unknown>
        if (typeof body.status === 'string') acc.status = body.status
        if (typeof body.concurrency === 'number') acc.concurrency = body.concurrency
        ok(toDto(acc))
      })
      return
    }
    send(404, { code: 404, message: '不存在' })
  })

  const toDto = (a: FakeAccount): Record<string, unknown> => {
    // 真实接口不返回令牌，只返回 credentials_status
    const { refresh_token: _rt, access_token: _at, ...cred } = a.credentials as Record<string, unknown>
    return {
      id: a.id,
      name: a.name,
      platform: 'openai',
      type: 'oauth',
      status: a.status,
      error_message: a.error_message,
      proxy_id: a.proxy_id,
      schedulable: a.schedulable,
      priority: a.priority,
      concurrency: a.concurrency,
      rate_multiplier: a.rate_multiplier,
      current_concurrency: a.current_concurrency,
      credentials: cred,
      credentials_status: { has_refresh_token: Boolean(a.credentials.refresh_token) },
      extra: a.extra,
      group_ids: a.group_ids,
      groups: a.group_ids.map((id) => ({ id, name: `g${id}`, platform: 'openai' })),
      created_at: a.created_at,
    }
  }

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  state.close = () =>
    new Promise((r) => {
      server.closeAllConnections()
      server.close(() => r())
    })
  return state
}
