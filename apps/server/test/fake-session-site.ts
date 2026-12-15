import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * Session Studio 桩：模拟「失效重登」页面元素与 `/api/v1/relogin` NDJSON 接口（占位数据，不含真实账号）。
 *
 * 邮箱约定：
 * - 含 "fail"：登录失败，错误「密码验证失败」。
 * - 含 "mailcode"：页面弹出邮箱验证码框，取消后不再有结果。
 * - 含 "noexport"：登录成功，但 sub2api 导出里没有该账号。
 * - 其余：登录成功，套餐 plus。
 * @author wangzhong
 */
export interface FakeStudio {
  url: string
  close(): Promise<void>
  /** 每次登录请求的邮箱，按到达顺序 */
  requests: string[]
  /** 提交时页面「执行模式」选择的值 */
  concurrency: string[]
}

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (claims: unknown): string => `${b64({ alg: 'none' })}.${b64(claims)}.sig`

const credentialFor = (email: string) => ({
  id_token: jwt({ 'https://api.openai.com/auth': { organizations: [{ id: 'org-other' }, { id: 'org-default', is_default: true }] } }),
  access_token: jwt({ client_id: 'app_fake_client', exp: 1798000000 }),
  refresh_token: `rt_studio_${email.split('@')[0]}_0123456789`,
  account_id: `ws_${email.split('@')[0]}`,
  email,
  type: 'codex',
  disabled: false,
})

const PAGE = `<!doctype html><html><body>
<button type="button" id="nav-other">格式转换</button>
<button type="button" id="nav-relogin">失效重登</button>
<section id="relogin-view" hidden>
  <textarea id="relogin-input"></textarea>
  <select id="relogin-concurrency"><option value="1">顺序</option><option value="2">并发</option></select>
  <button id="start-relogin" type="button">开始重登</button>
  <dialog id="relogin-dialog"><button id="confirm-relogin" type="button">继续重登</button></dialog>
  <dialog id="relogin-email-code-dialog"><dd id="relogin-email-code-account"></dd><button id="cancel-relogin-email-code" type="button">取消登录</button></dialog>
  <dialog id="relogin-phone-dialog"><dd id="relogin-phone-account"></dd><button id="cancel-relogin-phone" type="button">取消登录</button></dialog>
  <select id="relogin-export-format"><option value="native">原始</option><option value="sub2api">sub2api</option></select>
  <button id="download-relogin-results" type="button">下载新 JSON</button>
</section>
<script>
const $ = (s) => document.querySelector(s)
const results = []
$('#nav-relogin').addEventListener('click', () => { $('#relogin-view').hidden = false })
$('#start-relogin').addEventListener('click', () => $('#relogin-dialog').show())
$('#cancel-relogin-email-code').addEventListener('click', () => $('#relogin-email-code-dialog').close())
$('#cancel-relogin-phone').addEventListener('click', () => $('#relogin-phone-dialog').close())
async function one(line) {
  const [email, password, mfa] = line.split('----')
  if (email.includes('mailcode')) {
    $('#relogin-email-code-account').textContent = email
    $('#relogin-email-code-dialog').show()
    return
  }
  const res = await window.fetch('/api/v1/relogin', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'start', email, auth_mode: 'password_2fa', password, mfa_secret: mfa }),
  })
  for (const l of (await res.text()).split('\\n')) {
    if (!l.trim()) continue
    const ev = JSON.parse(l)
    if (ev.type === 'result' && ev.payload.credential) results.push(ev.payload.credential)
  }
}
$('#confirm-relogin').addEventListener('click', async () => {
  $('#relogin-dialog').close()
  const lines = $('#relogin-input').value.split('\\n').filter(Boolean)
  const size = Number($('#relogin-concurrency').value)
  window.__mode = $('#relogin-concurrency').value
  fetch('/__mode?v=' + window.__mode)
  for (let i = 0; i < lines.length; i += size) await Promise.all(lines.slice(i, i + size).map(one))
})
$('#download-relogin-results').addEventListener('click', async () => {
  const res = await fetch('/__export', { method: 'POST', body: JSON.stringify(results) })
  const blob = new Blob([await res.text()], { type: 'application/json' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = 'relogin-results.sub2api.json'
  a.click()
})
</script></body></html>`

export async function startFakeSessionSite(): Promise<FakeStudio> {
  const requests: string[] = []
  const concurrency: string[] = []
  const readBody = (req: IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => resolve(raw))
    })

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return void res.end(PAGE)
    }
    if (url.pathname === '/__mode') {
      concurrency.push(url.searchParams.get('v') ?? '')
      return void res.end('ok')
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/relogin') {
      return void readBody(req).then((raw) => {
        const email = String((JSON.parse(raw) as { email: string }).email)
        requests.push(email)
        res.writeHead(202, { 'content-type': 'application/x-ndjson' })
        res.write(`${JSON.stringify({ type: 'progress', status: 'queued', position: 1, waiting_seconds: 0 })}\n`)
        if (email.includes('fail')) {
          const payload = {
            status: 'failed', error_code: 'password_verification_failed', message: '密码验证失败', stage: 'password',
            detail: '密码校验接口拒绝了请求',
          }
          return void res.end(`${JSON.stringify({ type: 'result', payload })}\n`)
        }
        res.end(`${JSON.stringify({ type: 'result', payload: { credential: credentialFor(email), events: [] } })}\n`)
      })
    }
    if (req.method === 'POST' && url.pathname === '/__export') {
      return void readBody(req).then((raw) => {
        const creds = (JSON.parse(raw) as ReturnType<typeof credentialFor>[]).filter((c) => !c.email.includes('noexport'))
        const accounts = creds.map((c) => ({
          name: c.email, platform: 'openai', type: 'oauth',
          credentials: {
            access_token: c.access_token, auth_mode: 'oauth', chatgpt_account_id: c.account_id, chatgpt_user_id: `user-${c.account_id}`,
            email: c.email, id_token: c.id_token, refresh_token: c.refresh_token, plan_type: 'plus',
          },
          extra: { email: c.email, source: 'cpa' }, concurrency: 10, priority: 1,
        }))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ exported_at: 'x', proxies: [], accounts }))
      })
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    requests,
    concurrency,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()) }),
  }
}
