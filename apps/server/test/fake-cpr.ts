import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * cpr 管理接口桩：校验 x-api-key，模拟 import / 列表接口。
 * @author wangzhong
 */
export interface FakeCpr {
  url: string
  imports: string[]
  /** 设为 'unknown' 时下一次导入返回 502 + code 50202；'reject' 返回 400 */
  nextImport: 'ok' | 'unknown' | 'reject'
  /** unknown 场景下，是否在目录中放入该账号 */
  registerOnUnknown: boolean
  close(): Promise<void>
}

export async function startFakeCpr(adminKey: string): Promise<FakeCpr> {
  const directory: { id: string; email: string }[] = []
  const state: FakeCpr = {
    url: '',
    imports: [],
    nextImport: 'ok',
    registerOnUnknown: false,
    close: async () => undefined,
  }
  const server = createServer((req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.headers['x-api-key'] !== adminKey) {
      return send(401, { code: 40103, message: '管理 API Key 错误', data: null })
    }
    const url = new URL(req.url ?? '/', 'http://x')
    if (req.method === 'GET' && url.pathname === '/api/admin/accounts') {
      const search = url.searchParams.get('search')?.toLowerCase()
      const items = directory.filter((d) => !search || d.email.includes(search))
      return send(200, { code: 200, message: 'OK', data: { items } })
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/accounts/import') {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const body = JSON.parse(raw) as { data: { accounts: { refreshToken: string }[] } }
        const rt = body.data.accounts[0].refreshToken
        state.imports.push(rt)
        const email = `${rt.replace('rt_fake_', '').replace(/_0123456789$/, '')}@example.com`
        const mode = state.nextImport
        state.nextImport = 'ok'
        if (mode === 'reject') return send(400, { code: 40001, message: '请求参数不合法', data: null })
        if (mode === 'unknown') {
          if (state.registerOnUnknown) directory.push({ id: `acct_${directory.length + 1}`, email })
          return send(502, { code: 50202, message: '执行结果未知', data: null })
        }
        const id = `acct_${directory.length + 1}`
        directory.push({ id, email })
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
