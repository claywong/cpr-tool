import { chromium, type Page, type Response } from 'playwright'
import { scrub } from '../lib/mask'

/**
 * 授权站客户端：用 Playwright 提交一批账号并读取 RT。
 *
 * 站点行为来自阅读其前端代码（未对真实账号验证，见 docs/tech-spec.md R1）。
 * 所有选择器与字段名集中在本文件顶部，站点改版时只改这里。
 * @author wangzhong
 */
export const SITE = {
  accountsInput: '#accountsInput',
  retryInput: '#retryCountInput',
  workspaceInput: '#workspaceInput',
  submitButton: '#submitButton',
  /** 站点把成功任务（含 refreshToken）存在这个 localStorage 键 */
  storageKey: 'codexOAuthSuccessfulTasks',
  /** 返回 tasks[] 的接口路径 */
  apiPattern: /\/api\/(submissions|tasks)(\/|\?|$)/,
}

export interface AuthInput {
  email: string
  password: string
  mfaSecret: string
}

export interface AuthResult {
  email: string
  status: 'success' | 'failed'
  refreshToken?: string
  errorMessage?: string
}

export interface AuthOptions {
  retryCount?: number
  workspaceId?: string
  timeoutMs: number
  /** 每个账号状态变化时回调（用于实时进度） */
  onProgress?: (email: string, message: string) => void
}

export interface AuthSiteClient {
  authorizeBatch(accounts: AuthInput[], opts: AuthOptions): Promise<AuthResult[]>
}

interface SiteTask {
  email?: string
  status?: string
  step?: string
  stepMessage?: string
  refreshToken?: string
  errorMessage?: string
}

/** 从任意站点响应 JSON 中取 tasks 数组。 */
export function extractTasks(json: unknown): SiteTask[] {
  if (!json || typeof json !== 'object') return []
  const obj = json as { tasks?: unknown; result?: { tasks?: unknown } }
  const tasks = obj.tasks ?? obj.result?.tasks
  return Array.isArray(tasks) ? (tasks as SiteTask[]) : []
}

export class PlaywrightAuthSiteClient implements AuthSiteClient {
  constructor(
    private readonly siteUrl: string,
    private readonly headless: boolean,
  ) {}

  async authorizeBatch(accounts: AuthInput[], opts: AuthOptions): Promise<AuthResult[]> {
    const wanted = new Map(accounts.map((a) => [a.email.toLowerCase(), a]))
    const latest = new Map<string, SiteTask>()
    const secrets = accounts.flatMap((a) => [a.password, a.mfaSecret])

    // D9：每次新建浏览器与上下文，结束即关闭，不在磁盘留下 localStorage。
    const browser = await chromium.launch({ headless: this.headless })
    try {
      const context = await browser.newContext()
      const page = await context.newPage()
      page.on('response', (res) => void this.collect(res, wanted, latest, opts, secrets))

      await page.goto(this.siteUrl, { waitUntil: 'domcontentloaded' })
      await page.waitForSelector(SITE.accountsInput, { state: 'visible', timeout: 30_000 })
      await page.fill(
        SITE.accountsInput,
        accounts.map((a) => `${a.email}----${a.password}----${a.mfaSecret}`).join('\n'),
      )
      if (opts.retryCount !== undefined) await page.fill(SITE.retryInput, String(opts.retryCount))
      if (opts.workspaceId) await page.fill(SITE.workspaceInput, opts.workspaceId)
      await page.click(SITE.submitButton)

      const deadline = Date.now() + opts.timeoutMs
      while (Date.now() < deadline) {
        if (this.allTerminal(wanted, latest)) break
        await page.waitForTimeout(1500)
      }
      await this.fillFromLocalStorage(page, wanted, latest)

      return [...wanted.keys()].map((email) => this.toResult(email, latest.get(email), secrets))
    } finally {
      await browser.close()
    }
  }

  private async collect(
    res: Response,
    wanted: Map<string, AuthInput>,
    latest: Map<string, SiteTask>,
    opts: AuthOptions,
    secrets: string[],
  ): Promise<void> {
    try {
      if (!SITE.apiPattern.test(new URL(res.url()).pathname + new URL(res.url()).search)) return
      if (!res.ok()) return
      const json: unknown = await res.json()
      for (const task of extractTasks(json)) {
        const key = task.email?.toLowerCase()
        if (!key || !wanted.has(key)) continue
        const prev = latest.get(key)
        // RT 一旦拿到就不被后续不含 RT 的响应覆盖
        latest.set(key, { ...prev, ...task, refreshToken: task.refreshToken ?? prev?.refreshToken })
        const msg = scrub(task.stepMessage ?? task.step ?? task.status ?? '', secrets)
        if (task.status !== prev?.status || task.step !== prev?.step) opts.onProgress?.(key, msg)
      }
    } catch {
      // 非 JSON 或页面已关闭的响应直接忽略
    }
  }

  private allTerminal(wanted: Map<string, AuthInput>, latest: Map<string, SiteTask>): boolean {
    for (const key of wanted.keys()) {
      const t = latest.get(key)
      if (!t) return false
      if (t.status === 'failed') continue
      if (t.status === 'success' && t.refreshToken) continue
      return false
    }
    return true
  }

  /** 兜底：站点已把成功任务写入 localStorage，从中补读 RT。 */
  private async fillFromLocalStorage(
    page: Page,
    wanted: Map<string, AuthInput>,
    latest: Map<string, SiteTask>,
  ): Promise<void> {
    try {
      const raw = await page.evaluate((k) => localStorage.getItem(k), SITE.storageKey)
      if (!raw) return
      const list = JSON.parse(raw) as SiteTask[]
      for (const task of list) {
        const key = task.email?.toLowerCase()
        if (!key || !wanted.has(key) || !task.refreshToken) continue
        const prev = latest.get(key)
        if (!prev?.refreshToken) latest.set(key, { ...prev, ...task, status: 'success' })
      }
    } catch {
      // 读取失败不影响主路径
    }
  }

  private toResult(email: string, task: SiteTask | undefined, secrets: string[]): AuthResult {
    if (task?.status === 'success' && task.refreshToken) {
      return { email, status: 'success', refreshToken: task.refreshToken }
    }
    if (!task) return { email, status: 'failed', errorMessage: '授权超时或站点没有返回该账号的任务' }
    const reason = task.errorMessage || task.stepMessage || `授权未完成（状态 ${task.status ?? '未知'}）`
    return { email, status: 'failed', errorMessage: scrub(reason, secrets) }
  }
}
