import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { AuthInput, AuthResult, AuthSiteClient } from '../src/clients/auth-site-client'
import type { DataAccount } from '../src/clients/sub2api-client'

/**
 * 转换站桩：模拟「协议登录」页面元素、SSE 流水线接口和 sub2api 导出接口（占位数据，不含真实账号）。
 *
 * 邮箱约定：
 * - 含 "fail"：账号处理失败，错误「密码错误」。
 * - 含 "noexport"：流水线成功，但两个导出里都没有该账号。
 * - 含 "free"：只有个人空间，套餐 free。
 * - 含 "multi"：个人空间（plus）加 Business 空间（team）。
 * - 含 "bizonly"：只有 Business 空间。
 * - 其余：只有个人空间（plus）。
 * @author wangzhong
 */
export interface FakeExport {
  personal?: DataAccount
  business?: DataAccount
  error?: string
}

const dataAccount = (email: string, workspace: string, plan: string): DataAccount => ({
  name: email,
  platform: 'openai',
  type: 'oauth',
  credentials: {
    email,
    chatgpt_account_id: workspace,
    plan_type: plan,
    refresh_token: `rt_fake_${email.split('@')[0]}_0123456789`,
    access_token: 'at_fake_placeholder',
  },
  extra: { email },
  concurrency: 50,
  priority: 1,
})

/** 按邮箱约定生成转换站的导出内容。 */
export function fakeExportFor(email: string): FakeExport {
  const local = email.split('@')[0]
  if (email.includes('fail')) return { error: '密码错误' }
  if (email.includes('noexport')) return {}
  if (email.includes('bizonly')) return { business: dataAccount(email, `ws_b_${local}`, 'team') }
  if (email.includes('multi')) {
    return { personal: dataAccount(email, `ws_p_${local}`, 'plus'), business: dataAccount(email, `ws_b_${local}`, 'team') }
  }
  if (email.includes('free')) return { personal: dataAccount(email, `ws_p_${local}`, 'free') }
  return { personal: dataAccount(email, `ws_p_${local}`, 'plus') }
}

/** 不启动浏览器的授权桩：直接按约定返回授权结果，并记录每批调用。 */
export function stubAuthSite(calls: { emails: string[]; proxyPool: string[] }[] = []): AuthSiteClient {
  return {
    authorizeBatch: async (accounts: AuthInput[], opts): Promise<AuthResult[]> => {
      calls.push({ emails: accounts.map((a) => a.email), proxyPool: opts.proxyPool })
      return accounts.map((a): AuthResult => {
        const e = fakeExportFor(a.email.toLowerCase())
        const list = [e.personal, e.business].filter((x): x is DataAccount => Boolean(x))
        if (e.error) return { email: a.email, status: 'failed', errorMessage: e.error }
        if (list.length === 0) return { email: a.email, status: 'failed', errorMessage: '转换站没有为该账号导出 RT' }
        return { email: a.email, status: 'success', accounts: list }
      })
    },
  }
}

const HTML = `<!doctype html><html><body>
<nav><button class="top-nav-item" data-format="sub2api">格式转换</button>
<button class="top-nav-item" data-format="protocol-login" id="nav-login">协议登录</button></nav>
<section id="login-workbench" style="display:none">
  <textarea id="login-accounts"></textarea>
  <label><input type="radio" name="login-proxy-mode" value="direct" checked />默认出口</label>
  <label><input type="radio" name="login-proxy-mode" value="pool" />自定义代理池</label>
  <textarea id="login-proxy-pool" style="display:none"></textarea>
  <button id="start-protocol-login" type="button">开始获取全部 RT</button>
  <button id="export-login-personal" type="button" disabled>下载个人 sub2api</button>
  <button id="export-login-business" type="button" disabled>下载 Business sub2api</button>
  <div id="login-status"></div>
</section>
<script>
const $ = (s) => document.querySelector(s)
$('#nav-login').addEventListener('click', () => { $('#login-workbench').style.display = 'block' })
document.querySelectorAll('input[name="login-proxy-mode"]').forEach((r) => r.addEventListener('change', () => {
  $('#login-proxy-pool').style.display = $('input[name="login-proxy-mode"]:checked').value === 'pool' ? 'block' : 'none'
}))
let personalIds = [], businessIds = []
$('#start-protocol-login').addEventListener('click', async () => {
  const mode = $('input[name="login-proxy-mode"]:checked').value
  const res = await window.fetch('/api/v2/accounts/protocol-login-pipeline', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ text: $('#login-accounts').value, proxyMode: mode, proxyPool: mode === 'pool' ? $('#login-proxy-pool').value : '' }),
  })
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    buf += dec.decode(value || new Uint8Array(), { stream: !done })
    const parts = buf.split(/\\r?\\n\\r?\\n/); buf = parts.pop() || ''
    for (const p of parts) {
      if (!p.includes('event: summary')) continue
      const data = JSON.parse(p.split('\\n').find((l) => l.startsWith('data:')).slice(5))
      personalIds = data.results.filter((r) => r.personalOk).map((r) => r.id)
      businessIds = data.results.filter((r) => r.businessSuccess > 0).map((r) => r.id)
      $('#export-login-personal').disabled = personalIds.length === 0
      $('#export-login-business').disabled = businessIds.length === 0
      $('#login-status').textContent = '全部流程完成'
    }
    if (done) break
  }
})
async function exportKind(kind) {
  const ids = kind === 'business' ? businessIds : personalIds
  const res = await window.fetch('/api/v2/accounts/export-sub2api', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids, rtKind: kind }),
  })
  const payload = await res.json()
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload)], { type: 'application/json' }))
  const a = document.createElement('a'); a.href = url; a.download = 'sub2api-login-' + kind + '.json'
  document.body.append(a); a.click(); a.remove()
}
$('#export-login-personal').addEventListener('click', () => exportKind('personal'))
$('#export-login-business').addEventListener('click', () => exportKind('business'))
</script></body></html>`

export interface FakeSite {
  url: string
  close(): Promise<void>
  /** 提交过的邮箱（按提交顺序） */
  submitted: string[]
  /** 每次提交时页面选择的代理模式（direct / pool） */
  modes: string[]
  /** 每次提交时填写的代理池文本 */
  pools: string[]
  /** 流水线每个事件之间的间隔，用于测试超时 */
  delayMs: number
}

export async function startFakeAuthSite(): Promise<FakeSite> {
  const submitted: string[] = []
  const modes: string[] = []
  const pools: string[] = []
  /** id → 邮箱，id 从 1 起全站递增 */
  const idToEmail = new Map<number, string>()
  let nextId = 1
  const state = { delayMs: 50 }

  const readJson = (req: import('node:http').IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {}))
    })
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  const server: Server = createServer((req, res) => {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return void res.end(HTML)
    }
    if (req.method === 'POST' && req.url === '/api/v2/accounts/protocol-login-pipeline') {
      void readJson(req).then(async (body) => {
        const emails = String(body.text ?? '').split('\n').filter(Boolean).map((l) => l.split('----')[0].toLowerCase())
        submitted.push(...emails)
        modes.push(String(body.proxyMode ?? ''))
        pools.push(String(body.proxyPool ?? ''))
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
        const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        const ids = emails.map((email) => {
          const id = nextId++
          idToEmail.set(id, email)
          return id
        })
        // account_start 同时带 id 与邮箱；之后的事件只带 id，用来验证客户端的 id→邮箱映射
        ids.forEach((id, i) => send('account_start', { id, email: emails[i] }))
        await sleep(state.delayMs)
        ids.forEach((id) => send('account_log', { id, msg: '验证密码', level: 'info' }))
        await sleep(state.delayMs)
        const results = ids.map((id) => {
          const e = fakeExportFor(idToEmail.get(id) as string)
          const personalOk = Boolean(e.personal)
          const businessSuccess = e.business ? 1 : 0
          const ok = !e.error
          send('account_done', { id, ok, error: e.error, personalOk, businessSuccess })
          return { id, ok, error: e.error, personalOk, businessSuccess }
        })
        await sleep(state.delayMs)
        send('summary', {
          success: results.filter((r) => r.ok).length,
          failed: results.filter((r) => !r.ok).length,
          accounts: ids.map((id) => ({ id, email: idToEmail.get(id) })),
          results,
        })
        res.end()
      })
      return
    }
    if (req.method === 'POST' && req.url === '/api/v2/accounts/export-sub2api') {
      void readJson(req).then((body) => {
        const kind = body.rtKind === 'business' ? 'business' : 'personal'
        const accounts = ((body.ids ?? []) as number[]).flatMap((id) => {
          const a = fakeExportFor(idToEmail.get(id) ?? '')[kind]
          return a ? [a] : []
        })
        json(200, { ok: true, type: 'sub2api-data', version: 1, proxies: [], accounts })
      })
      return
    }
    json(404, {})
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/`,
    submitted,
    modes,
    pools,
    get delayMs() {
      return state.delayMs
    },
    set delayMs(v: number) {
      state.delayMs = v
    },
    close: () =>
      new Promise((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  }
}
