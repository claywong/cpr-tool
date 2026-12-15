import { readFile } from 'node:fs/promises'
import { chromium, type Page } from 'playwright'
import { scrub } from '../lib/mask'
import type { DataAccount } from './sub2api-client'

/**
 * 转换站（GPTAuthBridge）「协议登录」客户端：用 Playwright 提交一批账号，
 * 选「自定义代理池」，等流水线结束后下载个人 / Business 的 sub2api 导出。
 *
 * 站点行为来自阅读其前端代码（未对真实账号验证，见 docs/tech-spec.md）。
 * 所有选择器集中在本文件顶部，站点改版时只改这里。
 * @author wangzhong
 */
export const SITE = {
  navProtocolLogin: 'button[data-format="protocol-login"]',
  accountsInput: '#login-accounts',
  proxyModePool: 'input[name="login-proxy-mode"][value="pool"]',
  proxyPoolInput: '#login-proxy-pool',
  startButton: '#start-protocol-login',
  exportPersonal: '#export-login-personal',
  exportBusiness: '#export-login-business',
  /** 流水线接口：返回 text/event-stream，事件名 account_log / account_done / summary */
  pipelinePath: '/api/v2/accounts/protocol-login-pipeline',
}

export interface AuthInput {
  email: string
  password: string
  mfaSecret: string
}

export interface AuthResult {
  email: string
  status: 'success' | 'failed'
  /** 授权成功时：该邮箱下全部工作空间的 sub2api-data 账号条目（含令牌，只能暂存加密库） */
  accounts?: DataAccount[]
  errorMessage?: string
}

export interface AuthOptions {
  /** 登录用代理池，每项形如 socks5://user:pass@host:port；为空时用站点默认出口 */
  proxyPool: string[]
  timeoutMs: number
  /** 每个账号状态变化时回调（用于实时进度） */
  onProgress?: (email: string, message: string) => void
}

export interface AuthSiteClient {
  authorizeBatch(accounts: AuthInput[], opts: AuthOptions): Promise<AuthResult[]>
}

interface SseState {
  idToEmail: Map<string, string>
  errors: Map<string, string>
  summaryDone: boolean
}

/** 注入页面：复制流水线 SSE 的响应流，把每个事件块交给 __sse（页面自己的读取不受影响）。 */
const TEE_SCRIPT = `(() => {
  const orig = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const res = await orig(input, init)
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || ''
      if (url.includes(${JSON.stringify(SITE.pipelinePath)}) && res.body) {
        const reader = res.clone().body.getReader()
        const dec = new TextDecoder()
        ;(async () => {
          let buf = ''
          for (;;) {
            const { value, done } = await reader.read()
            buf += dec.decode(value || new Uint8Array(), { stream: !done })
            const parts = buf.split(/\\r?\\n\\r?\\n/)
            buf = parts.pop() || ''
            for (const p of parts) window.__sse(p)
            if (done) break
          }
          if (buf.trim()) window.__sse(buf)
        })().catch(() => {})
      }
    } catch (e) {}
    return res
  }
})()`

/** 解析一个 SSE 事件块；注释行和无 data 的块返回 null。 */
export function parseSseChunk(chunk: string): { name: string; data: Record<string, unknown> } | null {
  let name = 'message'
  const lines: string[] = []
  for (const line of chunk.split(/\r?\n/)) {
    if (line.startsWith('event:')) name = line.slice(6).trim()
    else if (line.startsWith('data:')) lines.push(line.slice(5).trimStart())
  }
  if (lines.length === 0) return null
  try {
    const data = JSON.parse(lines.join('\n')) as unknown
    return data && typeof data === 'object' ? { name, data: data as Record<string, unknown> } : null
  } catch {
    return null
  }
}

/** 导出条目对应的邮箱（小写）。 */
export function emailOfDataAccount(a: DataAccount): string | null {
  const cred = a.credentials ?? {}
  const v = (cred.email as string) || ((a.extra ?? {}).email as string) || a.name
  return v ? v.toLowerCase() : null
}

export class PlaywrightAuthSiteClient implements AuthSiteClient {
  constructor(
    private readonly siteUrl: string,
    private readonly headless: boolean,
  ) {}

  async authorizeBatch(accounts: AuthInput[], opts: AuthOptions): Promise<AuthResult[]> {
    const wanted = new Map(accounts.map((a) => [a.email.toLowerCase(), a]))
    const secrets = [...accounts.flatMap((a) => [a.password, a.mfaSecret]), ...opts.proxyPool.flatMap(proxySecrets)]
    const sse: SseState = { idToEmail: new Map(), errors: new Map(), summaryDone: false }

    // 每次新建浏览器与上下文，结束即关闭，不在磁盘留下 localStorage。
    const browser = await chromium.launch({ headless: this.headless })
    try {
      const context = await browser.newContext({ acceptDownloads: true })
      const page = await context.newPage()
      await page.exposeFunction('__sse', (chunk: string) => this.onSse(chunk, wanted, sse, opts, secrets))
      await page.addInitScript(TEE_SCRIPT)

      await page.goto(this.siteUrl, { waitUntil: 'domcontentloaded' })
      await page.click(SITE.navProtocolLogin)
      await page.waitForSelector(SITE.accountsInput, { state: 'visible', timeout: 30_000 })
      await page.fill(
        SITE.accountsInput,
        accounts.map((a) => `${a.email}----${a.password}----${a.mfaSecret}`).join('\n'),
      )
      if (opts.proxyPool.length > 0) {
        await page.check(SITE.proxyModePool)
        await page.fill(SITE.proxyPoolInput, opts.proxyPool.join('\n'))
      }
      await page.click(SITE.startButton)

      const deadline = Date.now() + opts.timeoutMs
      while (Date.now() < deadline && !sse.summaryDone) await page.waitForTimeout(1500)

      const exported = [
        ...(await this.download(page, SITE.exportPersonal)),
        ...(await this.download(page, SITE.exportBusiness)),
      ]
      return [...wanted.keys()].map((email) => this.toResult(email, exported, sse, secrets))
    } finally {
      await browser.close()
    }
  }

  private onSse(chunk: string, wanted: Map<string, AuthInput>, sse: SseState, opts: AuthOptions, secrets: string[]): void {
    const ev = parseSseChunk(chunk)
    if (!ev) return
    const d = ev.data
    const id = d.id !== undefined ? String(d.id) : d.accountId !== undefined ? String(d.accountId) : null
    const emailField = typeof d.email === 'string' ? d.email.toLowerCase() : null
    if (id && emailField) sse.idToEmail.set(id, emailField)
    if (ev.name === 'summary') {
      for (const a of (Array.isArray(d.accounts) ? d.accounts : []) as { id?: unknown; email?: unknown }[]) {
        if (a.id !== undefined && typeof a.email === 'string') sse.idToEmail.set(String(a.id), a.email.toLowerCase())
      }
      for (const r of (Array.isArray(d.results) ? d.results : []) as { id?: unknown; ok?: unknown; error?: unknown; email?: unknown }[]) {
        const email = (typeof r.email === 'string' ? r.email.toLowerCase() : null) ?? sse.idToEmail.get(String(r.id))
        if (email && r.ok === false && typeof r.error === 'string') sse.errors.set(email, r.error)
      }
      sse.summaryDone = true
      return
    }
    const email = emailField ?? (id ? sse.idToEmail.get(id) : undefined)
    if (!email || !wanted.has(email)) return
    if (ev.name === 'account_done' && d.ok === false) {
      sse.errors.set(email, String(d.error ?? '账号处理失败'))
    }
    if (ev.name === 'account_log' || ev.name === 'account_done') {
      const msg = scrub(String(d.msg ?? d.error ?? (d.ok ? '完成' : '')), secrets)
      if (msg) opts.onProgress?.(email, msg)
    }
  }

  /** 点击导出按钮并读取下载的 JSON；按钮不可用（本次没有该类 RT）时返回空数组。 */
  private async download(page: Page, selector: string): Promise<DataAccount[]> {
    try {
      // 页面收到 summary 后才异步启用导出按钮，这里等它启用；一直不可用说明本次没有该类 RT
      const enabled = await page
        .waitForSelector(`${selector}:not([disabled])`, { state: 'attached', timeout: 3000 })
        .then(() => true, () => false)
      if (!enabled) return []
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30_000 }), page.click(selector)])
      const path = await dl.path()
      if (!path) return []
      const json = JSON.parse(await readFile(path, 'utf8')) as { accounts?: DataAccount[] }
      return Array.isArray(json.accounts) ? json.accounts : []
    } catch {
      return []
    }
  }

  private toResult(email: string, exported: DataAccount[], sse: SseState, secrets: string[]): AuthResult {
    // 同一邮箱同一工作空间在个人 / Business 导出里只留一份
    const seen = new Set<string>()
    const mine = exported.filter((a) => {
      if (emailOfDataAccount(a) !== email) return false
      const key = String(a.credentials?.chatgpt_account_id ?? a.name)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    if (mine.length > 0) return { email, status: 'success', accounts: mine }
    const reason = sse.errors.get(email) ?? (sse.summaryDone ? '转换站没有为该账号导出 RT' : '授权超时或转换站没有返回该账号的结果')
    return { email, status: 'failed', errorMessage: scrub(reason, secrets) }
  }
}

/** 代理 URL 中需要脱敏的片段（用户名、密码）。 */
function proxySecrets(url: string): string[] {
  try {
    const u = new URL(url)
    return [decodeURIComponent(u.username), decodeURIComponent(u.password)].filter(Boolean)
  } catch {
    return []
  }
}
