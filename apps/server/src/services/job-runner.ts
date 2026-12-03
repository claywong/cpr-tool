import { EventEmitter } from 'node:events'
import type { AuthSiteClient } from '../clients/auth-site-client'
import type { CprAccount, CprClient } from '../clients/cpr-client'
import type { AccountSecrets, AccountStatus, Repository } from '../db/repository'
import { scrub } from '../lib/mask'
import type { ImportSettingsService } from './import-settings'

/**
 * 一次运行的编排：分批授权 → 取得 RT → 导入 cpr → 更新状态 → 推送事件。
 * 同一时刻只允许一个运行中的任务。
 * @author wangzhong
 */
export interface JobOptions {
  ids?: number[]
  statuses?: AccountStatus[]
  retryCount?: number
  workspaceId?: string
}

export type JobEvent =
  | { type: 'item'; jobId: number; accountId: number; email: string; status: AccountStatus; message: string | null }
  | { type: 'log'; jobId: number; message: string }
  | { type: 'done'; jobId: number; status: 'finished' | 'stopped' }

export interface RunnerConfig {
  batchSize: number
  batchTimeoutMs: number
}

export class JobAlreadyRunningError extends Error {}
export class NothingToRunError extends Error {}

export class JobRunner extends EventEmitter {
  private currentJob: number | null = null
  private stopRequested = false
  private running: Promise<void> = Promise.resolve()

  constructor(
    private readonly repo: Repository,
    private readonly cpr: CprClient,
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
    const jobId = this.repo.createJob(ids, { retryCount: opts.retryCount, workspaceId: opts.workspaceId })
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
      const importOnly: AccountSecrets[] = []
      const needAuth: AccountSecrets[] = []
      for (const id of ids) {
        const s = this.repo.getSecrets(id)
        if (!s) continue
        // 已暂存 RT 的账号只重试导入，不重复授权
        if (s.rt && ['authorized', 'import_failed', 'import_unknown'].includes(s.status)) importOnly.push(s)
        else needAuth.push(s)
      }
      this.log(jobId, `共 ${ids.length} 个账号：仅导入 ${importOnly.length}，需授权 ${needAuth.length}`)

      for (const s of importOnly) {
        if (this.stopRequested) break
        await this.importOne(jobId, s, s.rt as string)
      }
      // 授权站的「Team 空间 ID」是整次提交共用的，所以按目标空间分组再分批
      const pin = this.importSettings.get().pinWorkspace
      const groups = new Map<string, AccountSecrets[]>()
      for (const s of needAuth) {
        const pinned = pin ? await this.pinTarget(jobId, s) : null
        const ws = pinned || opts.workspaceId || ''
        groups.set(ws, [...(groups.get(ws) ?? []), s])
      }
      for (const [ws, list] of groups) {
        for (let i = 0; i < list.length && !this.stopRequested; i += this.cfg.batchSize) {
          await this.authAndImport(jobId, list.slice(i, i + this.cfg.batchSize), opts, ws || undefined)
        }
      }
    } catch (e) {
      this.log(jobId, `任务异常：${scrub(e instanceof Error ? e.message : String(e))}`)
    } finally {
      const status = this.stopRequested ? 'stopped' : 'finished'
      this.repo.finishJob(jobId, status)
      this.emit('event', { type: 'done', jobId, status } satisfies JobEvent)
    }
  }

  /**
   * 固定工作空间的目标 ID。记录的空间在 cpr 中是 free 时返回 null：
   * 账号可能已升级到付费空间，继续固定会一直授权到 free。
   * cpr 中找不到该空间的账号、或查询失败时，保持固定。
   */
  private async pinTarget(jobId: number, s: AccountSecrets): Promise<string | null> {
    if (!s.upstreamAccountId) return null
    try {
      const page = await this.cpr.listAccounts({ search: s.email, pageSize: 50 })
      const hit = page.items.find(
        (i) => i.email?.toLowerCase() === s.email.toLowerCase() && i.upstreamAccountId === s.upstreamAccountId,
      )
      if (hit && hit.planType.toLowerCase() === 'free') {
        this.log(jobId, `${s.email}：记录的工作空间 ${s.upstreamAccountId} 在 cpr 中是 free，本次不固定工作空间`)
        return null
      }
    } catch {
      // 查询失败时保持固定
    }
    return s.upstreamAccountId
  }

  private async authAndImport(
    jobId: number,
    batch: AccountSecrets[],
    opts: JobOptions,
    workspaceId: string | undefined,
  ): Promise<void> {
    for (const s of batch) {
      this.repo.incAttempts(s.id)
      this.setState(jobId, s, 'authorizing', null)
    }
    const byEmail = new Map(batch.map((s) => [s.email.toLowerCase(), s]))
    const pinned = workspaceId !== undefined && workspaceId !== opts.workspaceId
    this.log(jobId, `开始授权一批 ${batch.length} 个账号${pinned ? `（固定工作空间 ${workspaceId}）` : ''}`)
    const secrets = batch.flatMap((s) => [s.password, s.mfaSecret])
    let results
    try {
      results = await this.auth.authorizeBatch(
        batch.map((s) => ({ email: s.email, password: s.password, mfaSecret: s.mfaSecret })),
        {
          retryCount: opts.retryCount,
          workspaceId,
          timeoutMs: this.cfg.batchTimeoutMs,
          onProgress: (email, message) => {
            const s = byEmail.get(email.toLowerCase())
            if (s) this.log(jobId, `${s.email}：${message}`)
          },
        },
      )
    } catch (e) {
      const message = scrub(`授权站访问失败：${e instanceof Error ? e.message : String(e)}`, secrets)
      for (const s of batch) this.fail(jobId, s, 'auth_failed', message)
      return
    }

    const resultByEmail = new Map(results.map((r) => [r.email.toLowerCase(), r]))
    for (const s of batch) {
      const r = resultByEmail.get(s.email.toLowerCase())
      if (r?.status === 'success' && r.refreshToken) {
        this.repo.saveRt(s.id, r.refreshToken)
        this.setState(jobId, s, 'authorized', null)
        if (this.stopRequested) continue
        await this.importOne(jobId, s, r.refreshToken)
      } else {
        const why = r?.errorMessage ?? '授权失败'
        this.fail(jobId, s, 'auth_failed', pinned ? `${why}（已固定工作空间 ${workspaceId}）` : why)
      }
    }
  }

  private async importOne(jobId: number, s: AccountSecrets, rt: string): Promise<void> {
    // 上次结果未知：先核对 cpr 账号目录，已存在则不重复导入
    if (s.status === 'import_unknown') {
      const found = await this.lookup(s.email)
      if (found) return await this.succeed(jobId, s, found, false)
    }
    let target
    try {
      target = await this.importSettings.resolve(await this.boundProxyOf(s))
    } catch (e) {
      return this.fail(jobId, s, 'import_failed', e instanceof Error ? e.message : '导入配置不可用')
    }
    this.log(jobId, `${s.email} 导入配置：${target.description}`)
    this.setState(jobId, s, 'importing', null)
    const outcome = await this.cpr.importRefreshToken(rt, target.extras)
    if (outcome.kind === 'ok') return await this.succeed(jobId, s, outcome.accountIds[0] ?? null)
    if (outcome.kind === 'rejected') return this.fail(jobId, s, 'import_failed', outcome.message)
    const found = await this.lookup(s.email)
    if (found) return await this.succeed(jobId, s, found, false)
    this.fail(jobId, s, 'import_unknown', `${outcome.message}（cpr 目录中未找到该账号，可重试）`)
  }

  /**
   * 该邮箱在 cpr 中已绑定的出口代理 ID（复用代理开关关闭、没有绑定或查询失败时为 null）。
   * 同邮箱有多条时，优先取上游空间与本地记录一致的，其次取非 free 的，最后取任意一条。
   */
  private async boundProxyOf(s: AccountSecrets): Promise<string | null> {
    if (!this.importSettings.get().reuseProxy) return null
    try {
      const page = await this.cpr.listAccounts({ search: s.email, pageSize: 50 })
      const bound = page.items.filter((i) => i.email?.toLowerCase() === s.email.toLowerCase() && i.outboundProxyId)
      const pick =
        bound.find((i) => s.upstreamAccountId && i.upstreamAccountId === s.upstreamAccountId) ??
        bound.find((i) => i.planType.toLowerCase() !== 'free') ??
        bound[0]
      return pick?.outboundProxyId ?? null
    } catch {
      return null
    }
  }

  private async lookup(email: string): Promise<string | null> {
    try {
      return await this.cpr.findAccountByEmail(email)
    } catch {
      return null
    }
  }

  /**
   * @param idTrusted 账号 ID 是否来自导入响应。按邮箱查目录得到的 ID 可能是同邮箱的旧账号，不可信。
   */
  private async succeed(jobId: number, s: AccountSecrets, cprAccountId: string | null, idTrusted = true): Promise<void> {
    this.repo.markImported(s.id, cprAccountId)
    const freeOnly = await this.postImportCheck(jobId, s, idTrusted ? cprAccountId : null)
    if (freeOnly) {
      this.repo.markFreeOnly(s.id, freeOnly)
      this.repo.setJobItem(jobId, s.id, 'free_only', freeOnly)
      this.emit('event', {
        type: 'item', jobId, accountId: s.id, email: s.email, status: 'free_only', message: freeOnly,
      } satisfies JobEvent)
      return
    }
    this.repo.setJobItem(jobId, s.id, 'imported', null)
    this.emit('event', {
      type: 'item', jobId, accountId: s.id, email: s.email, status: 'imported', message: null,
    } satisfies JobEvent)
  }

  /**
   * 导入成功后核对 cpr：记录上游工作空间 ID；同邮箱出现多个账号时写入提醒。
   * 开启「清理 free」时先删除多余的 free 账号。核对失败不影响导入结果。
   * 返回非空字符串表示：新账号是 free，已从 cpr 删除，调用方应把本地状态记为 free_only。
   */
  private async postImportCheck(jobId: number, s: AccountSecrets, cprAccountId: string | null): Promise<string | null> {
    try {
      const page = await this.cpr.listAccounts({ search: s.email, pageSize: 50 })
      const same = page.items.filter((i) => i.email?.toLowerCase() === s.email.toLowerCase())
      const own = same.find((i) => i.id === cprAccountId) ?? (same.length === 1 ? same[0] : undefined)
      const cleaned = await this.cleanupFree(jobId, s, own, same)
      if (own?.upstreamAccountId && !cleaned.ownDeleted && own.planType.toLowerCase() !== 'free') this.repo.setUpstream(s.id, own.upstreamAccountId)
      if (cleaned.ownDeleted) return `授权结果是 free 空间，已从 cpr 删除（没有可用的付费空间）`
      if (cleaned.remaining > 1) {
        const warning = `cpr 中该邮箱有 ${cleaned.remaining} 个账号（上游工作空间不同），请检查是否重复`
        this.repo.setWarning(s.id, warning)
        this.log(jobId, `${s.email}：${warning}`)
      } else {
        this.repo.setWarning(s.id, null)
      }
    } catch {
      // 核对只是附加检查，cpr 暂时查不到时跳过
    }
    return null
  }

  /**
   * 清理 free 账号。无法确定新账号是哪一条时不删除。删除失败只记日志，保留警告。
   * 新账号是 free：删除新账号。新账号不是 free：删除同邮箱的其他 free 账号。
   */
  private async cleanupFree(
    jobId: number,
    s: AccountSecrets,
    own: CprAccount | undefined,
    same: CprAccount[],
  ): Promise<{ ownDeleted: boolean; remaining: number }> {
    const keep = { ownDeleted: false, remaining: same.length }
    if (!this.importSettings.get().cleanupFree || !own) return keep
    const isFree = (a: CprAccount): boolean => a.planType.toLowerCase() === 'free'
    const victims = isFree(own) ? [own] : same.filter((i) => i.id !== own.id && isFree(i))
    if (victims.length === 0) return keep
    try {
      await this.cpr.deleteAccounts(victims.map((v) => v.id))
    } catch (e) {
      this.log(jobId, `${s.email}：清理 free 账号失败：${scrub(e instanceof Error ? e.message : String(e))}`)
      return keep
    }
    this.log(jobId, `${s.email}：已从 cpr 删除 ${victims.length} 个 free 账号（${victims.map((v) => v.id).join('、')}）`)
    return { ownDeleted: isFree(own), remaining: same.length - victims.length }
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
