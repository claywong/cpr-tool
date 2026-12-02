import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * 授权站桩：模拟真实站点的页面元素与 /api/submissions 接口（占位数据，不含真实账号）。
 * 邮箱含 "fail" 时授权失败；其余成功并返回 rt_fake_<local>。
 * @author wangzhong
 */
const HTML = `<!doctype html><html><body>
<textarea id="accountsInput"></textarea>
<input id="retryCountInput" type="number" value="0">
<input id="workspaceInput">
<button id="submitButton">开始授权</button>
<script>
document.getElementById('submitButton').addEventListener('click', async () => {
  const accounts = document.getElementById('accountsInput').value
  const res = await fetch('/api/submissions', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ accounts }) })
  const { submissionId } = await res.json()
  const poll = async () => {
    const r = await fetch('/api/submissions/' + submissionId)
    const p = await r.json()
    const ok = p.tasks.filter(t => t.status === 'success' && t.refreshToken)
    localStorage.setItem('codexOAuthSuccessfulTasks', JSON.stringify(ok))
    if (p.tasks.some(t => t.status === 'queued' || t.status === 'running')) setTimeout(poll, 300)
  }
  poll()
})
</script></body></html>`

export interface FakeSite {
  url: string
  close(): Promise<void>
  submitted: string[]
}

export async function startFakeAuthSite(): Promise<FakeSite> {
  const submissions = new Map<string, { emails: string[]; polls: number }>()
  const submitted: string[] = []
  const server: Server = createServer((req, res) => {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return void res.end(HTML)
    }
    if (req.method === 'POST' && req.url === '/api/submissions') {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const { accounts } = JSON.parse(raw) as { accounts: string }
        const emails = accounts.split('\n').filter(Boolean).map((l) => l.split('----')[0].toLowerCase())
        submitted.push(...emails)
        const id = `sub-${submissions.size + 1}`
        submissions.set(id, { emails, polls: 0 })
        json(200, { submissionId: id, tasks: emails.map((email) => ({ email, status: 'queued' })) })
      })
      return
    }
    const m = req.url?.match(/^\/api\/submissions\/([^/?]+)/)
    if (req.method === 'GET' && m) {
      const sub = submissions.get(m[1])
      if (!sub) return json(404, {})
      sub.polls += 1
      const done = sub.polls >= 2
      return json(200, {
        tasks: sub.emails.map((email) => {
          if (!done) return { email, status: 'running', step: 'initializing' }
          if (email.includes('fail')) return { email, status: 'failed', errorMessage: '密码错误' }
          return { email, status: 'success', refreshToken: `rt_fake_${email.split('@')[0]}_0123456789` }
        }),
      })
    }
    json(404, {})
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/`,
    submitted,
    close: () => new Promise((r) => server.close(() => r())),
  }
}
