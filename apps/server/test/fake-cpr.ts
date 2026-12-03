import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * cpr 管理接口桩：校验 x-api-key，模拟 import / 列表接口。
 * @author wangzhong
 */
export interface FakeCpr {
  url: string
  imports: string[]
  /** 设置后，账号列表接口返回这些行（含 status、errorReason、accountId） */
  /** cpr 账号目录；测试可直接放入已有账号 */
  directory: { id: string; email: string; accountId: string; planTypeDisplay: string; status: string; outboundProxyId?: string | null }[]
  /** 下一次导入生成的账号套餐与上游空间 ID */
  nextPlan: string
  nextUpstream: string
  /** 被删除的账号 ID */
  deleted: string[]
  /** 设为 true 时删除接口返回 500 */
  failDelete: boolean
  accountRows: { id: string; email: string; status: string; errorReason: string | null; accountId: string | null }[] | null
  /** 每次导入的完整请求体 */
  importBodies: Record<string, unknown>[]
  proxies: { id: string; name: string; endpoint: string; enabled: boolean; accountCount: number }[]
  /** 设为 'unknown' 时下一次导入返回 502 + code 50202；'reject' 返回 400 */
  nextImport: 'ok' | 'unknown' | 'reject'
  /** unknown 场景下，是否在目录中放入该账号 */
  registerOnUnknown: boolean
  close(): Promise<void>
}

export async function startFakeCpr(adminKey: string): Promise<FakeCpr> {
  const directory: FakeCpr['directory'] = []
  const state: FakeCpr = {
    url: '',
    directory,
    nextPlan: 'Team',
    nextUpstream: 'ws_team',
    deleted: [],
    failDelete: false,
    imports: [],
    accountRows: null,
    importBodies: [],
    proxies: [
      { id: 'proxy_a', name: 'a', endpoint: 'http://10.0.0.1:8001', enabled: true, accountCount: 3 },
      { id: 'proxy_b', name: 'b', endpoint: 'socks5://10.0.0.2:8002', enabled: true, accountCount: 1 },
      { id: 'proxy_c', name: 'c', endpoint: 'http://10.0.0.3:8003', enabled: false, accountCount: 0 },
    ],
    nextImport: 'ok',
    registerOnUnknown: false,
    close: async () => undefined,
  }
  const entry = (id: string, email: string, outboundProxyId: string | null = null): FakeCpr['directory'][number] => ({
    id, email, accountId: state.nextUpstream, planTypeDisplay: state.nextPlan, status: 'normal', outboundProxyId,
  })
  const server = createServer((req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.headers['x-api-key'] !== adminKey) {
      return send(401, { code: 40103, message: '管理 API Key 错误', data: null })
    }
    const url = new URL(req.url ?? '/', 'http://x')
    if (req.method === 'GET' && url.pathname === '/api/admin/account-groups/options') {
      const items = [
        { id: 'grp_ok', name: '正常', color: '#0f0', enabled: true },
        { id: 'grp_bad', name: '小黑屋', color: '#000', enabled: true },
      ]
      return send(200, { code: 200, message: 'OK', data: { items, page: {}, configRevision: 1 } })
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/proxies') {
      const page = { page: 1, pageSize: 200, total: state.proxies.length, totalPages: 1 }
      return send(200, { code: 200, message: 'OK', data: { items: state.proxies, page } })
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/accounts') {
      const search = url.searchParams.get('search')?.toLowerCase()
      const source = state.accountRows ?? directory
      const items = source.filter((d) => !search || d.email.includes(search))
      return send(200, { code: 200, message: 'OK', data: { items } })
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/accounts/delete') {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        if (state.failDelete) return send(500, { code: 50000, message: '内部错误', data: null })
        const { accountIds } = JSON.parse(raw) as { accountIds: string[] }
        for (const id of accountIds) {
          const at = directory.findIndex((d) => d.id === id)
          if (at >= 0) directory.splice(at, 1)
          state.deleted.push(id)
        }
        send(200, { code: 200, message: 'OK', data: { deletedCount: accountIds.length } })
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/accounts/import') {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const body = JSON.parse(raw) as { data: { accounts: { refreshToken: string }[] }; outboundProxyId?: string }
        state.importBodies.push(body as unknown as Record<string, unknown>)
        const used = state.proxies.find((p) => p.id === body.outboundProxyId)
        if (used) used.accountCount += 1
        const rt = body.data.accounts[0].refreshToken
        state.imports.push(rt)
        const email = `${rt.replace('rt_fake_', '').replace(/_0123456789$/, '')}@example.com`
        const mode = state.nextImport
        state.nextImport = 'ok'
        if (mode === 'reject') return send(400, { code: 40001, message: '请求参数不合法', data: null })
        if (mode === 'unknown') {
          if (state.registerOnUnknown) directory.push(entry(`acct_${directory.length + 1}`, email))
          return send(502, { code: 50202, message: '执行结果未知', data: null })
        }
        const id = `acct_${directory.length + 1}`
        directory.push(entry(id, email, body.outboundProxyId ?? null))
        send(201, { code: 200, message: 'OK', data: { importedCount: 1, accountIds: [id] } })
      })
      return
    }
    send(404, { code: 40401, message: '不存在', data: null })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  state.close = () => new Promise((r) => server.close(() => r()))
  return state
}
