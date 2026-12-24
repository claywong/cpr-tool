import { EventEmitter } from 'node:events'
import type { AuthSiteClient } from '../clients/auth-site-client'
import type { DataAccount, Sub2apiAccount, Sub2apiClient } from '../clients/sub2api-client'
import type { AccountSecrets, AccountStatus, Repository } from '../db/repository'
import { scrub } from '../lib/mask'
import type { ImportSettingsService } from './import-settings'

/**
 * 一次运行的编排：分批授权（转换站，用 sub2api 的 ws_ 代理池）→ 取得 sub2api-data 账号条目
 * → 导入 sub2api → 更新状态 → 推送事件。同一时刻只允许一个运行中的任务。
 * @author wangzhong
 */
export interface JobOptions {
  /** 仅内部补货任务使用。不得从普通任务的 HTTP 请求透传。 */
  purchaseGroup?: string
  ids?: number[]
  statuses?: AccountStatus[]
}

/** 登录代理池取 sub2api 中名称以此开头的启用代理 */
export const LOGIN_PROXY_PREFIX = 'ws_'

export type JobEvent =
  | { type: 'item'; jobId: number; accountId: number; email: string; status: AccountStatus; message: string | null }
  | { type: 'log'; jobId: number; message: string }
  | { type: 'done'; jobId: number; status: 'finished' | 'stopped' }

export interface RunnerConfig {
  batchSize: number
  batchTimeoutMs: number
  /** 临时性失败的自动重试次数，默认 1。 */
  retries?: number
  /** 重试前的等待时间，默认 30 秒。 */
  retryDelayMs?: number
  /** 导入后等待质量计划出现并触发首次检测的最长时间。0 或缺省表示不触发。 */
  qualityWaitMs?: number
  /** 查询质量计划的间隔，默认 5 秒。 */
  qualityPollMs?: number
}

/**
 * 自动重试的失败：
 * - 临时性失败：授权超时、转换站或网络故障、验证码求解超时、sub2api 查询超时。
 * - 账号自身问题：需要邮箱验证码、只有 free 空间、工作空间不唯一。授权结果可能不稳定，重试时重新授权一次。
 * 邮箱重复、结果未知（import_unknown）不重试，重试可能重复建号。
 */
const TRANSIENT = /超时|没有返回|net::ERR|ERR_|连接|访问失败|代理连通性|Turnstile|辅助验证|未能读取有效账号会话|无法查询 sub2api|fetch failed|ECONN|ETIMEDOUT|HTTP 5\d\d/i
const NOT_UNIQUE = /没有唯一的(?:Team|付费)/ // 旧版本的错误文案含 Team，保留匹配
const REAUTH = new RegExp('需要邮箱验证码|需要手机验证|' + NOT_UNIQUE.source)
export const isRetryable = (status: string, error: string | null) =>
  status === 'free_only' ||
  ((status === 'auth_failed' || status === 'import_failed') && (TRANSIENT.test(error ?? '') || REAUTH.test(error ?? '')))

export class JobAlreadyRunningError extends Error {}
export class NothingToRunError extends Error {}

export class JobRunner extends EventEmitter {
  private currentJob: number | null = null
  private stopRequested = false
  private running: Promise<void> = Promise.resolve()
  private readonly qualityTasks = new Set<Promise<void>>()

  constructor(
    private readonly repo: Repository,
    private readonly sub2api: Sub2apiClient,
    private readonly auth: AuthSiteClient,
    private readonly cfg: RunnerConfig,
    private readonly importSettings: ImportSettingsService,
  ) {
    super()
  }

  currentJobId(): number | null {
    return this.currentJob
  }

  /** 测试用：等待当前任务结束。 */
  whenIdle(): Promise<void> {
    return this.running
  }

  start(opts: JobOptions): number {
    if (this.currentJob !== null) throw new JobAlreadyRunningError('已有任务在运行')
    const ids = this.repo.selectIds({ ids: opts.ids, statuses: opts.statuses })
    if (ids.length === 0) throw new NothingToRunError('没有可运行的账号')
    const jobId = this.repo.createJob(ids, {})
    this.currentJob = jobId
    this.stopRequested = false
    this.running = this.run(jobId, ids, opts).finally(() => {
      this.currentJob = null
    })
    return jobId
  }

  stop(jobId: number): boolean {
    if (this.currentJob !== jobId) return false
    this.stopRequested = true
    return true
  }

  private async run(jobId: number, ids: number[], opts: JobOptions): Promise<void> {
    try {
      await this.pass(jobId, ids, opts)
      const retries = this.cfg.retries ?? 1
      for (let n = 1; n <= retries && !this.stopRequested; n++) {
        const again = ids.filter((id) => {
          const v = this.repo.getView(id)
          return !!v && isRetryable(v.status, v.error)
        })
        if (!again.length) break
        // 已暂存的授权结果有问题（工作空间不唯一）时，清掉暂存结果，让重试重新授权而不是只重试导入。
        for (const id of again) if (NOT_UNIQUE.test(this.repo.getView(id)?.error ?? '')) this.repo.clearRt(id)
        this.log(jobId, `${again.length} 个账号导入失败，等待后自动重试（第 ${n}/${retries} 次）`)
        await this.wait(this.cfg.retryDelayMs ?? 30000)
        if (this.stopRequested) break
        await this.pass(jobId, again, opts)
      }
    } catch (e) {
      this.log(jobId, `任务异常：${scrub(e instanceof Error ? e.message : String(e))}`)
    } finally {
      const status = this.stopRequested ? 'stopped' : 'finished'
      this.repo.finishJob(jobId, status)
      this.emit('event', { type: 'done', jobId, status } satisfies JobEvent)
    }
  }

  /** 按秒分段等待，停止任务时可以提前结束。 */
  private async wait(ms: number): Promise<void> {
    for (let left = ms; left > 0 && !this.stopRequested; left -= 1000)
      await new Promise((r) => setTimeout(r, Math.min(1000, left)))
  }

  private async pass(jobId: number, ids: number[], opts: JobOptions): Promise<void> {
    const importOnly: AccountSecrets[] = []
    const needAuth: AccountSecrets[] = []
    for (const id of ids) {
      const s = this.repo.getSecrets(id)
      if (!s) continue
      // sub2api 里已有该邮箱且全部状态正常：不授权、不覆盖，只记录本地
      if (await this.skipIfHealthy(jobId, s)) continue
      // 已暂存授权结果的账号只重试导入，不重复授权
      if (s.rt && ['authorized', 'import_failed', 'import_unknown'].includes(s.status)) importOnly.push(s)
      else needAuth.push(s)
    }
    this.log(jobId, `共 ${ids.length} 个账号：仅导入 ${importOnly.length}，需授权 ${needAuth.length}`)

    for (const s of importOnly) {
      if (this.stopRequested) break
      await this.importOne(jobId, s, s.rt as string, opts.purchaseGroup)
    }
    for (let i = 0; i < needAuth.length && !this.stopRequested; i += this.cfg.batchSize) {
      await this.authAndImport(jobId, needAuth.slice(i, i + this.cfg.batchSize), opts.purchaseGroup)
    }
  }

  /**
   * 检测 sub2api 中该邮箱的账号：至少有一个，且全部 status=active（正常）时，
   * 本地记为 imported 并写入这些账号 ID，返回 true。其余情况返回 false。
   * 无法查询 sub2api 时不授权（授权会覆盖凭据），本地记为 import_failed，返回 true。
   */
  private async skipIfHealthy(jobId: number, s: AccountSecrets): Promise<boolean> {
    let existing: Sub2apiAccount[]
    try {
      existing = await this.sub2api.findAccountsByEmail(s.email)
    } catch (e) {
      this.fail(jobId, s, 'import_failed', `无法查询 sub2api，未授权：${e instanceof Error ? e.message : String(e)}`)
      return true
    }
    if (existing.length === 0 || existing.some((a) => a.status !== 'active')) return false
    const message = `sub2api 中已有 ${existing.length} 个账号且状态正常，跳过授权，只记录本地`
    this.repo.markImported(s.id, existing.map((a) => a.id))
    this.repo.setJobItem(jobId, s.id, 'imported', message)
    this.log(jobId, `${s.email}：${message}`)
    this.emit('event', {
      type: 'item', jobId, accountId: s.id, email: s.email, status: 'imported', message,
    } satisfies JobEvent)
    return true
  }

  private async authAndImport(jobId: number, batch: AccountSecrets[], purchaseGroup?: string): Promise<void> {
    for (const s of batch) {
      this.repo.incAttempts(s.id)
      this.setState(jobId, s, 'authorizing', null)
    }
    const byEmail = new Map(batch.map((s) => [s.email.toLowerCase(), s]))
    const secrets = batch.flatMap((s) => [s.password, s.mfaSecret])

    // 转换站：每批运行前现拉 ws_ 代理做登录代理池，拉不到时不退回默认出口，整批失败。
    // Session Studio：不支持代理池，用站点自己的出口。
    let proxyPool: string[] = []
    if (this.importSettings.get().authProvider === 'session') {
      this.log(jobId, '登录通道：Session Studio（不使用登录代理池，用站点出口）')
    } else {
      try {
        const proxies = await this.sub2api.listProxiesWithAuth(LOGIN_PROXY_PREFIX)
        if (proxies.length === 0) throw new Error(`sub2api 中没有启用的 ${LOGIN_PROXY_PREFIX} 代理`)
        proxyPool = proxies.map((p) => p.url)
        this.log(jobId, `登录代理池：${proxies.map((p) => p.name).join('、')}`)
      } catch (e) {
        const message = scrub(`获取登录代理失败：${e instanceof Error ? e.message : String(e)}`, secrets)
        for (const s of batch) this.fail(jobId, s, 'auth_failed', message)
        return
      }
    }

    this.log(jobId, `开始授权一批 ${batch.length} 个账号`)
    let results
    try {
      results = await this.auth.authorizeBatch(
        batch.map((s) => ({ email: s.email, password: s.password, mfaSecret: s.mfaSecret })),
        {
          proxyPool,
          timeoutMs: this.cfg.batchTimeoutMs,
          onProgress: (email, message) => {
            const s = byEmail.get(email.toLowerCase())
            if (s) this.log(jobId, `${s.email}：${message}`)
          },
        },
      )
    } catch (e) {
      const message = scrub(`转换站访问失败：${e instanceof Error ? e.message : String(e)}`, [...secrets, ...proxyPool])
      for (const s of batch) this.fail(jobId, s, 'auth_failed', message)
      return
    }

    const resultByEmail = new Map(results.map((r) => [r.email.toLowerCase(), r]))
    for (const s of batch) {
      const r = resultByEmail.get(s.email.toLowerCase())
      if (r?.status === 'success' && r.accounts?.length) {
        const staged = JSON.stringify(r.accounts)
        this.repo.saveRt(s.id, staged)
        this.setState(jobId, s, 'authorized', null)
        if (this.stopRequested) continue
        await this.importOne(jobId, s, staged, purchaseGroup)
      } else {
        this.fail(jobId, s, 'auth_failed', r?.errorMessage ?? '授权失败')
      }
    }
  }

  /**
   * 把一个邮箱的授权结果（每个工作空间一条）写入 sub2api。
   * - sub2api 里已有同邮箱、同工作空间的账号：更新其凭据，保留原分组与代理。
   * - 其余新建，并按「导入配置」绑定代理（同邮箱已有账号绑定了代理时优先复用）。
   */
  private async importOne(jobId: number, s: AccountSecrets, staged: string, purchaseGroup?: string): Promise<void> {
    let incoming: DataAccount[]
    try {
      incoming = JSON.parse(staged) as DataAccount[]
    } catch {
      return this.fail(jobId, s, 'import_failed', '暂存的授权结果损坏，请重新授权')
    }
    const cfg = this.importSettings.get()
    if (purchaseGroup) {
      // 有 Team 类空间时只取它（忽略同邮箱的个人 plus 空间）；没有时取付费空间（plus、pro 等）。必须正好 1 个。
      const paid = incoming.filter((a) => !isFree(a))
      const team = paid.filter(isTeamLike)
      incoming = team.length ? team : paid
      if (incoming.length !== 1) return this.fail(jobId, s, 'import_failed', '采购账号没有唯一的付费工作空间')
    }
    if (cfg.cleanupFree) incoming = incoming.filter((a) => !isFree(a))
    if (incoming.length === 0) {
      return this.freeOnly(jobId, s, '授权结果只有 free 空间，已按「清理 free」丢弃，没有导入')
    }
    this.setState(jobId, s, 'importing', null)
    try {
      const before = await this.sub2api.findAccountsByEmail(s.email)
      const beforeIds = new Set(before.map((a) => a.id))
      if (purchaseGroup && before.length) return this.fail(jobId, s, 'import_failed', '采购邮箱重复，未覆盖')
      const byWorkspace = new Map(before.flatMap((a) => (a.upstreamAccountId ? [[a.upstreamAccountId, a] as const] : [])))
      const toUpdate = incoming.filter((a) => byWorkspace.has(wsOf(a)))
      const toCreate = incoming.filter((a) => !byWorkspace.has(wsOf(a)))

      for (const a of toUpdate) {
        const old = byWorkspace.get(wsOf(a)) as Sub2apiAccount
        await this.sub2api.refreshCredentials(old.id, a.credentials)
      }
      if (toUpdate.length > 0) this.log(jobId, `${s.email}：更新 ${toUpdate.length} 个已有账号的凭据`)
      if (toCreate.length > 0) {
        const created = await this.createAccounts(jobId, s, toCreate, before, purchaseGroup)
        if (created) return this.fail(jobId, s, created.status, created.message)
      }
      const after = await this.sub2api.findAccountsByEmail(s.email)
      const wanted = new Set(incoming.map(wsOf))
      const ids = after.filter((a) => a.upstreamAccountId && wanted.has(a.upstreamAccountId)).map((a) => a.id)
      await this.syncModels(jobId, s, ids)
      if (cfg.enableWsAndAudio) await this.enableWsAndAudio(jobId, s, ids)
      if (cfg.registerCredentialOps) await this.enrollCredentialOps(jobId, s, ids)
      // 必须在登记凭证运营之后：sub2api 在「按请求分散」模式下不允许首次 2FA 登记。
      await this.applyRequestProxies(jobId, s, after.filter((a) => !beforeIds.has(a.id)))
      this.repo.markImported(s.id, ids)
      this.repo.setJobItem(jobId, s.id, 'imported', null)
      this.emit('event', {
        type: 'item', jobId, accountId: s.id, email: s.email, status: 'imported', message: null,
      } satisfies JobEvent)
      // 采购导入由补货流程自己触发并核对检测，这里不重复触发。
      if (!purchaseGroup) this.triggerQuality(jobId, s, ids)
    } catch (e) {
      this.fail(jobId, s, 'import_failed', e instanceof Error ? e.message : String(e))
    }
  }

  /**
   * 「按请求分散」模式：给本次新建的账号写入多代理出口。已有账号保持原配置。
   * 失败只记日志，账号保留单代理，不影响导入结果。
   */
  private async applyRequestProxies(jobId: number, s: AccountSecrets, created: Sub2apiAccount[]): Promise<void> {
    for (const acc of created) {
      try {
        const proxyIds = await this.importSettings.pickRequestProxies(acc.outboundProxyId)
        if (proxyIds.length === 0) return
        await this.sub2api.setRequestProxies([acc.id], proxyIds)
        this.log(jobId, `${s.email}：账号 ${acc.id} 已设为按请求分散（${proxyIds.length} 个代理）`)
      } catch (e) {
        this.log(jobId, `${s.email}：账号 ${acc.id} 设置按请求分散代理失败，沿用单代理：${scrub(e instanceof Error ? e.message : String(e))}`)
      }
    }
  }

  /**
   * 导入后在后台触发首次降智检测，不阻塞导入任务。
   * 等不到计划或触发失败只记日志，不影响导入结果；之后仍按检测模板的 cron 检测。
   */
  private triggerQuality(jobId: number, s: AccountSecrets, accountIds: string[]): void {
    const waitMs = this.cfg.qualityWaitMs ?? 0
    if (waitMs <= 0 || accountIds.length === 0) return
    const pollMs = this.cfg.qualityPollMs ?? 5000
    const task = Promise.all(
      accountIds.map(async (id) => {
        try {
          const n = await this.sub2api.runQualityWhenPlanned(id, { waitMs, pollMs })
          this.log(
            jobId,
            n > 0
              ? `${s.email}：账号 ${id} 已触发降智检测`
              : `${s.email}：账号 ${id} 在 ${Math.round(waitMs / 1000)} 秒内没有质量计划，未触发降智检测`,
          )
        } catch (e) {
          this.log(jobId, `${s.email}：账号 ${id} 触发降智检测失败：${scrub(e instanceof Error ? e.message : String(e))}`)
        }
      }),
    ).then(() => undefined)
    this.qualityTasks.add(task)
    void task.finally(() => this.qualityTasks.delete(task))
  }

  /** 测试用：等待后台的降智检测触发完成。 */
  async whenQualityIdle(): Promise<void> {
    while (this.qualityTasks.size) await Promise.all([...this.qualityTasks])
  }

  /** 新建账号并绑定代理。失败时返回要记录的状态与原因，成功返回 null。 */
  private async createAccounts(
    jobId: number,
    s: AccountSecrets,
    toCreate: DataAccount[],
    before: Sub2apiAccount[],
    purchaseGroup?: string,
  ): Promise<{ status: AccountStatus; message: string } | null> {
    const boundProxy = before.find((a) => a.outboundProxyId)?.outboundProxyId ?? null
    let target
    try {
      target = await this.importSettings.resolve(boundProxy)
    } catch (e) {
      return { status: 'import_failed', message: e instanceof Error ? e.message : '导入配置不可用' }
    }
    this.log(jobId, `${s.email} 新建 ${toCreate.length} 个账号，导入配置：${target.description}`)
    const accounts = toCreate.map((a) => ({
      ...a,
      ...(target.extras.concurrency ? { concurrency: target.extras.concurrency } : {}),
      ...(target.extras.priority ? { priority: target.extras.priority } : {}),
      ...(target.extras.rateMultiplier != null ? { rate_multiplier: target.extras.rateMultiplier } : {}),
    }))
    // 补货导入：订单分组加上导入设置里的分组，账号因降智移出订单分组后仍留在其余分组
    const extras = purchaseGroup
      ? { ...target.extras, groupIds: [...new Set([purchaseGroup, ...(target.extras.groupIds ?? [])])] }
      : target.extras
    const outcome = await this.sub2api.importAccounts(accounts, extras)
    const beforeIds = new Set(before.map((a) => a.id))
    if (outcome.kind === 'rejected') return { status: 'import_failed', message: outcome.message }
    const after = await this.lookup(s.email)
    const added = after.filter((a) => !beforeIds.has(a.id))
    if (outcome.kind === 'unknown') {
      const have = new Set(added.map((a) => a.upstreamAccountId))
      if (!toCreate.every((a) => have.has(wsOf(a)))) {
        return { status: 'import_unknown', message: `${outcome.message}（sub2api 中未找到全部新账号，可重试）` }
      }
    }
    if (target.proxyId && added.length > 0) {
      await this.sub2api.setProxy(added.map((a) => a.id), target.proxyId)
    }
    return null
  }

  /**
   * 向上游同步每个账号支持的全部模型，并写成模型白名单。
   * 转换站导出的白名单可能不全；更新凭据时也会把它覆盖回去，所以新建和更新的账号都要同步。
   * 失败只记日志，不影响导入结果。
   */
  private async syncModels(jobId: number, s: AccountSecrets, accountIds: string[]): Promise<void> {
    for (const id of accountIds) {
      try {
        const models = await this.sub2api.syncUpstreamModels(id)
        await this.sub2api.setModelMapping([id], models)
        this.log(jobId, `${s.email}：账号 ${id} 已同步 ${models.length} 个上游模型`)
      } catch (e) {
        this.log(jobId, `${s.email}：账号 ${id} 同步上游模型失败，沿用现有模型：${scrub(e instanceof Error ? e.message : String(e))}`)
      }
    }
  }

  /** 失败只记日志，不影响导入结果。 */
  private async enableWsAndAudio(jobId: number, s: AccountSecrets, accountIds: string[]): Promise<void> {
    try {
      await this.sub2api.enableWsAndAudio(accountIds)
      this.log(jobId, `${s.email}：已开启 WS ctx_pool 和视频原声`)
    } catch (e) {
      this.log(jobId, `${s.email}：开启 WS 和视频原声失败：${scrub(e instanceof Error ? e.message : String(e))}`)
    }
  }

  /**
   * 把账号的登录密码与 2FA 密钥登记到 sub2api 的凭证运营。同邮箱的每个工作空间账号各登记一次。
   * 失败只记日志，不影响导入结果（常见原因：sub2api 还没初始化凭据加密）。
   */
  private async enrollCredentialOps(jobId: number, s: AccountSecrets, accountIds: string[]): Promise<void> {
    for (const id of accountIds) {
      try {
        await this.sub2api.enrollCredentialOps(id, { email: s.email, password: s.password, mfaSecret: s.mfaSecret })
        this.log(jobId, `${s.email}：账号 ${id} 已登记凭证运营`)
      } catch (e) {
        this.log(jobId, `${s.email}：账号 ${id} 登记凭证运营失败：${scrub(e instanceof Error ? e.message : String(e), [s.password, s.mfaSecret])}`)
      }
    }
  }

  private async lookup(email: string): Promise<Sub2apiAccount[]> {
    try {
      return await this.sub2api.findAccountsByEmail(email)
    } catch {
      return []
    }
  }

  private freeOnly(jobId: number, s: AccountSecrets, message: string): void {
    this.repo.markFreeOnly(s.id, message)
    this.repo.setJobItem(jobId, s.id, 'free_only', message)
    this.emit('event', {
      type: 'item', jobId, accountId: s.id, email: s.email, status: 'free_only', message,
    } satisfies JobEvent)
  }

  private fail(jobId: number, s: AccountSecrets, status: AccountStatus, message: string): void {
    this.setState(jobId, s, status, scrub(message, [s.password, s.mfaSecret]))
  }

  private setState(jobId: number, s: AccountSecrets, status: AccountStatus, message: string | null): void {
    this.repo.setStatus(s.id, status, message)
    this.repo.setJobItem(jobId, s.id, status, message)
    this.emit('event', {
      type: 'item', jobId, accountId: s.id, email: s.email, status, message,
    } satisfies JobEvent)
  }

  private log(jobId: number, message: string): void {
    this.emit('event', { type: 'log', jobId, message } satisfies JobEvent)
  }
}

const wsOf = (a: DataAccount): string => String(a.credentials?.chatgpt_account_id ?? '')
/** Team / Business 类空间。plan_type 可能是 team、business，或 self_serve_business_prolite 这类带前后缀的值。 */
const isTeamLike = (a: DataAccount): boolean => /team|business/.test(String(a.credentials?.plan_type ?? '').toLowerCase())
const isFree = (a: DataAccount): boolean => String(a.credentials?.plan_type ?? '').toLowerCase() === 'free'
