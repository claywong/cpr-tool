import { readFile } from 'node:fs/promises'
import { chromium, type Page } from 'playwright'
import { scrub } from '../lib/mask'
import { emailOfDataAccount, type AuthInput, type AuthOptions, type AuthResult, type AuthSiteClient } from './auth-site-client'
import type { DataAccount } from './sub2api-client'

/**
 * Session Studio（session.ameng2027.xyz）「失效重登」客户端。
 * 用 Playwright 在页面里提交一批「邮箱----密码----MFA」，监听页面发出的 `/api/v1/relogin`
 * 响应得到每个邮箱的成功或失败原因，再用页面的「sub2api」格式下载取得凭据条目。
 *
 * 与转换站的区别：不支持代理池（用站点自己的出口）；一次登录只返回一个工作空间；
 * 需要邮箱验证码或手机验证的账号无法自动完成，按失败返回。
 * 站点行为来自真实页面的一次实测（2026-12-15）。选择器集中在本文件顶部，站点改版时只改这里。
 * @author wangzhong
 */
export const STUDIO = {
  navReloginName: '失效重登',
  input: '#relogin-input',
  concurrency: '#relogin-concurrency',
  start: '#start-relogin',
  confirm: '#confirm-relogin',
  exportFormat: '#relogin-export-format',
  download: '#download-relogin-results',
  emailCodeDialog: '#relogin-email-code-dialog[open]',
  emailCodeAccount: '#relogin-email-code-account',
  emailCodeCancel: '#cancel-relogin-email-code',
  phoneDialog: '#relogin-phone-dialog[open]',
  phoneAccount: '#relogin-phone-account',
  phoneCancel: '#cancel-relogin-phone',
  /** 登录接口：返回 NDJSON，事件类型为 progress / result */
  reloginPath: '/api/v1/relogin',
}

/** sub2api 缺 client_id 时使用的 OpenAI Codex 客户端 ID（与 sub2api 内置值一致）。 */
export const DEFAULT_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'

/** 解码 JWT 的载荷；格式不对返回 null。不校验签名。 */
export function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string') return null
  const part = token.split('.')[1]
  if (!part) return null
  try {
    const v = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * 补全站点导出里缺少的凭据字段（client_id、expires_at、organization_id），
 * 使它与转换站导出的条目一致。已有的字段不覆盖。
 */
export function enrichEntry(a: DataAccount): DataAccount {
  const cred = { ...a.credentials }
  const access = decodeJwtPayload(cred.access_token)
  if (!cred.client_id) cred.client_id = typeof access?.client_id === 'string' ? access.client_id : DEFAULT_CLIENT_ID
  if (!cred.expires_at && typeof access?.exp === 'number') {
    cred.expires_at = new Date(access.exp * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  }
  if (!cred.organization_id) {
    const auth = decodeJwtPayload(cred.id_token)?.['https://api.openai.com/auth'] as { organizations?: { id?: string; is_default?: boolean }[] } | undefined
    const org = auth?.organizations?.find((o) => o.is_default) ?? auth?.organizations?.[0]
    if (org?.id) cred.organization_id = org.id
  }
  return { ...a, credentials: cred }
}

type Outcome = { ok: true } | { ok: false; reason: string }

/** 解析登录接口的 NDJSON 响应，返回最后一个 result 事件对应的结果；没有 result 返回 null。 */
export function parseReloginStream(body: string): Outcome | null {
  let outcome: Outcome | null = null
  for (const line of body.split('\n')) {
    if (!line.trim()) continue
    let ev: { type?: string; payload?: Record<string, unknown> }
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    if (ev.type !== 'result' || !ev.payload) continue
    const p = ev.payload
    if (p.credential && typeof p.credential === 'object') outcome = { ok: true }
    else {
      const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
      // 站点失败结果缺少 message 时，依次取 error_code、error、reason，再取步骤事件里最后一条说明。
      const last = Array.isArray(p.events)
        ? (p.events as Record<string, unknown>[]).map((e) => text(e?.message) || text(e?.error_code) || text(e?.detail)).filter(Boolean).pop()
        : ''
      const message =
        text(p.message) || text(p.error_code) || text(p.error) || text(p.reason) || (last ? `最后一步：${last.slice(0, 120)}` : '') ||
        `登录失败（站点没有返回错误信息，状态 ${text(p.status) || '无'}，响应字段 ${Object.keys(p).join(',') || '无'}）`
      const detail = text(p.detail)
      const stage = text(p.stage) ? `（阶段：${text(p.stage)}）` : ''
      outcome = { ok: false, reason: `${message}${detail ? `：${detail}` : ''}${stage}` }
    }
  }
  return outcome
}

export class SessionStudioClient implements AuthSiteClient {
  constructor(
    private readonly siteUrl: string,
    private readonly headless: boolean,
  ) {}

  async authorizeBatch(accounts: AuthInput[], opts: AuthOptions): Promise<AuthResult[]> {
    const wanted = new Map(accounts.map((a) => [a.email.toLowerCase(), a]))
    const secrets = accounts.flatMap((a) => [a.password, a.mfaSecret])
    const outcomes = new Map<string, Outcome>()

    // 每次新建浏览器与上下文，结束即关闭，不在磁盘留下 localStorage。
    const browser = await chromium.launch({ headless: this.headless })
    try {
      const context = await browser.newContext({ acceptDownloads: true })
      const page = await context.newPage()
      page.on('response', (res) => {
        if (!res.url().includes(STUDIO.reloginPath)) return
        void this.onRelogin(res, wanted, outcomes, opts, secrets)
      })
      await page.goto(this.siteUrl, { waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: STUDIO.navReloginName }).first().click()
      await page.waitForSelector(STUDIO.input, { state: 'visible', timeout: 30_000 })
      await page.fill(STUDIO.input, accounts.map((a) => `${a.email}----${a.password}----${a.mfaSecret}`).join('\n'))
      if (accounts.length > 1) await page.selectOption(STUDIO.concurrency, '2').catch(() => undefined)
      await page.click(STUDIO.start)
      await page.click(STUDIO.confirm)

      const deadline = Date.now() + opts.timeoutMs
      while (Date.now() < deadline && outcomes.size < wanted.size) {
        await this.cancelManualVerification(page, outcomes, opts)
        await page.waitForTimeout(1500)
      }

      const exported = outcomes.size > 0 && [...outcomes.values()].some((o) => o.ok) ? await this.download(page) : []
      return [...wanted.keys()].map((email) => this.toResult(email, exported, outcomes, secrets))
    } finally {
      await browser.close()
    }
  }

  private async onRelogin(
    res: import('playwright').Response,
    wanted: Map<string, AuthInput>,
    outcomes: Map<string, Outcome>,
    opts: AuthOptions,
    secrets: string[],
  ): Promise<void> {
    try {
      const email = String((res.request().postDataJSON() as { email?: unknown })?.email ?? '').toLowerCase()
      if (!wanted.has(email)) return
      const outcome = parseReloginStream(await res.text())
      if (!outcome) return
      // 人工验证已取消的账号保留取消时记录的原因
      if (!outcomes.has(email)) outcomes.set(email, outcome)
      opts.onProgress?.(email, outcome.ok ? '登录成功' : scrub(`登录失败：${outcome.reason}`, secrets))
    } catch {
      // 页面关闭或响应读取失败：该邮箱没有结果，最后按超时处理
    }
  }

  /** 无人值守时遇到邮箱验证码或手机验证弹窗：取消该账号的登录，并记为失败。 */
  private async cancelManualVerification(page: Page, outcomes: Map<string, Outcome>, opts: AuthOptions): Promise<void> {
    const dialogs = [
      { dialog: STUDIO.emailCodeDialog, account: STUDIO.emailCodeAccount, cancel: STUDIO.emailCodeCancel, what: '邮箱验证码' },
      { dialog: STUDIO.phoneDialog, account: STUDIO.phoneAccount, cancel: STUDIO.phoneCancel, what: '手机验证' },
    ]
    for (const d of dialogs) {
      if ((await page.locator(d.dialog).count()) === 0) continue
      const email = ((await page.textContent(d.account).catch(() => '')) ?? '').trim().toLowerCase()
      const reason = `该账号需要${d.what}，无法自动完成`
      if (email) outcomes.set(email, { ok: false, reason })
      opts.onProgress?.(email || '未知账号', reason)
      await page.click(d.cancel).catch(() => undefined)
    }
  }

  /** 选「sub2api」格式并下载本次生成的凭据；失败返回空数组。 */
  private async download(page: Page): Promise<DataAccount[]> {
    try {
      await page.selectOption(STUDIO.exportFormat, 'sub2api')
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30_000 }), page.click(STUDIO.download)])
      const path = await dl.path()
      if (!path) return []
      const json = JSON.parse(await readFile(path, 'utf8')) as { accounts?: DataAccount[] }
      return Array.isArray(json.accounts) ? json.accounts : []
    } catch {
      return []
    }
  }

  private toResult(email: string, exported: DataAccount[], outcomes: Map<string, Outcome>, secrets: string[]): AuthResult {
    const outcome = outcomes.get(email)
    if (!outcome) return { email, status: 'failed', errorMessage: '授权超时或站点没有返回该账号的结果' }
    if (!outcome.ok) return { email, status: 'failed', errorMessage: scrub(outcome.reason, secrets) }
    const mine = exported.filter((a) => emailOfDataAccount(a) === email).map(enrichEntry)
    if (mine.length === 0) return { email, status: 'failed', errorMessage: '登录成功，但站点没有导出该账号的凭据' }
    return { email, status: 'success', accounts: mine }
  }
}
