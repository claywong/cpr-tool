import type { Sub2apiAccount, Sub2apiClient } from '../clients/sub2api-client'
import type { Repository } from '../db/repository'
import { JobAlreadyRunningError, NothingToRunError, type JobRunner } from './job-runner'

/**
 * 守护：定期检查 sub2api 账号，凭据失效且本地有账号时自动重新导入。
 *
 * 安全设计：
 * - 只对白名单里的凭据类原因动作；被封、未验证只告警。
 * - 同一账号最多自动尝试 3 次，间隔 30 分钟 / 2 小时 / 6 小时；之后放弃，等人处理。
 * - 每轮、每日有上限；连续 3 次任务全部失败时只记录事件并发飞书通知，守护保持开启。
 * - 默认关闭，默认干跑（只记录「将会重新导入」）。
 * - 同邮箱在 sub2api 里有多个账号（每个工作空间一条）时，按邮箱合并为一个候选。
 * @author wangzhong
 */
export type GuardMode = 'dry_run' | 'auto'

export interface GuardSettings {
  enabled: boolean
  mode: GuardMode
  intervalMinutes: number
  perRoundLimit: number
  dailyLimit: number
  reasons: string[]
}

export const DEFAULT_GUARD_SETTINGS: GuardSettings = {
  enabled: false,
  mode: 'dry_run',
  intervalMinutes: 15,
  perRoundLimit: 3,
  dailyLimit: 20,
  reasons: ['access_token_expired', 'credential_expired', 'credential_invalid'],
}

/** 只告警、不自动重新导入的原因：重新授权无效或需要人处理。 */
export const ALERT_ONLY_REASONS = ['account_banned', 'account_unverified']
export const KNOWN_REASONS = [...DEFAULT_GUARD_SETTINGS.reasons, ...ALERT_ONLY_REASONS]

export const BACKOFF_MINUTES = [30, 120, 360]
export const MAX_ATTEMPTS = BACKOFF_MINUTES.length
const MAX_CONSECUTIVE_FAILED_JOBS = 3
/** 连续失败的飞书通知最短间隔，避免长期故障时刷屏。 */
const NOTIFY_INTERVAL_MS = 6 * 3_600_000
const SETTINGS_KEY = 'guard'
const META_KEY = 'guardMeta'
const LAST_KEY = 'guardLast'

export class GuardSettingsError extends Error {}

export type Decision =
  | 'would_reimport' // 干跑：满足条件
  | 'triggered' // 自动：已启动重新导入
  | 'alert_only'
  | 'ignored_reason'
  | 'no_local'
  | 'gave_up'
  | 'cooldown'
  | 'limit'

export interface Candidate {
  email: string
  sub2apiAccountId: string
  status: string
  reason: string | null
  localAccountId: number | null
  decision: Decision
  detail: string
}

export interface TickResult {
  at: string
  mode: GuardMode
  checked: number
  errorCount: number
  candidates: Candidate[]
  skippedReason: string | null
}

export function normalizeGuardSettings(input: unknown): GuardSettings {
  const m = { ...DEFAULT_GUARD_SETTINGS, ...((input ?? {}) as Record<string, unknown>) }
  const int = (v: unknown, name: string, min: number, max: number): number => {
    if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) {
      throw new GuardSettingsError(`${name} 必须是 ${min}–${max} 的整数`)
    }
    return v as number
  }
  if (typeof m.enabled !== 'boolean') throw new GuardSettingsError('enabled 必须是布尔值')
  if (m.mode !== 'dry_run' && m.mode !== 'auto') throw new GuardSettingsError('mode 取值不合法')
  if (!Array.isArray(m.reasons) || !m.reasons.every((r) => typeof r === 'string')) {
    throw new GuardSettingsError('reasons 必须是字符串数组')
  }
  const bad = (m.reasons as string[]).filter((r) => !KNOWN_REASONS.includes(r) || ALERT_ONLY_REASONS.includes(r))
  if (bad.length > 0) throw new GuardSettingsError(`这些原因不允许自动重新导入：${bad.join('、')}`)
  return {
    enabled: m.enabled,
    mode: m.mode,
    intervalMinutes: int(m.intervalMinutes, 'intervalMinutes', 1, 1440),
    perRoundLimit: int(m.perRoundLimit, 'perRoundLimit', 1, 20),
    dailyLimit: int(m.dailyLimit, 'dailyLimit', 1, 200),
    reasons: [...new Set(m.reasons as string[])],
  }
}

interface GuardMeta {
  consecutiveFailedJobs: number
  lastNotifiedAt?: string
}

export class GuardService {
  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private lastTickAt: Date | null = null
  private lastResult: TickResult | null = null
  private startupLogged = false

  constructor(
    private readonly repo: Repository,
    private readonly sub2api: Sub2apiClient,
    private readonly runner: JobRunner,
    private readonly now: () => Date = () => new Date(),
    private readonly notify?: (text: string, id: string) => Promise<void>,
  ) {}

  getSettings(): GuardSettings {
    return { ...DEFAULT_GUARD_SETTINGS, ...(this.repo.getSetting<Partial<GuardSettings>>(SETTINGS_KEY) ?? {}) }
  }

  saveSettings(input: unknown): GuardSettings {
    const settings = normalizeGuardSettings(input)
    this.repo.setSetting(SETTINGS_KEY, settings)
    return settings
  }

  status(): { lastTickAt: string | null; nextTickAt: string | null; running: boolean; lastResult: TickResult | null } {
    const s = this.getSettings()
    // 重启后内存为空，回退到上次落库的摘要，页面仍能看到守护最近一次检查
    const last = this.lastResult ?? this.repo.getSetting<TickResult>(LAST_KEY)
    const lastAt = this.lastTickAt ?? (last ? new Date(last.at) : null)
    const next = s.enabled && lastAt ? new Date(lastAt.getTime() + s.intervalMinutes * 60_000).toISOString() : null
    return { lastTickAt: lastAt?.toISOString() ?? null, nextTickAt: next, running: this.timer !== null, lastResult: last }
  }

  /** 启动定时器：每分钟看一次是否到点，这样修改间隔和开关无需重启。 */
  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.maybeTick(), 60_000)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private async maybeTick(): Promise<void> {
    const s = this.getSettings()
    if (!s.enabled || this.ticking) return
    const due = !this.lastTickAt || this.now().getTime() - this.lastTickAt.getTime() >= s.intervalMinutes * 60_000
    if (due) await this.tick().catch((e: unknown) => this.repo.addGuardEvent('error', null, null, errText(e)))
  }

  /** 执行一轮检查。force 表示手动触发，不看「守护是否启用」，但仍遵守模式。 */
  async tick(): Promise<TickResult> {
    if (this.ticking) throw new Error('守护正在检查中')
    this.ticking = true
    try {
      return await this.doTick()
    } finally {
      this.ticking = false
    }
  }

  private async doTick(): Promise<TickResult> {
    const settings = this.getSettings()
    const at = this.now()
    this.lastTickAt = at
    const mode: GuardMode = settings.mode
    const accounts = await this.sub2api.listAllAccounts()
    const errors = firstPerEmail(accounts.filter((a) => a.status === 'error'))
    this.resetHealthy(accounts)

    const local = this.repo.findByEmails(errors.flatMap((a) => (a.email ? [a.email] : [])))
    const candidates = errors.map((a) => this.decide(a, settings, local, at))

    // 每轮与每日上限
    const dayAgo = new Date(at.getTime() - 86_400_000).toISOString()
    let dailyLeft = settings.dailyLimit - this.repo.countGuardEventsSince('trigger', dayAgo)
    let roundLeft = settings.perRoundLimit
    for (const c of candidates.filter((x) => x.decision === 'would_reimport')) {
      if (roundLeft <= 0 || dailyLeft <= 0) {
        c.decision = 'limit'
        c.detail = roundLeft <= 0 ? `超过每轮上限 ${settings.perRoundLimit}` : `已达每日上限 ${settings.dailyLimit}`
      } else {
        roundLeft -= 1
        dailyLeft -= 1
      }
    }

    const result: TickResult = {
      at: at.toISOString(), mode, checked: accounts.length, errorCount: errors.length, candidates, skippedReason: null,
    }
    this.recordAlerts(candidates)
    this.recordCheck(result)
    const todo = candidates.filter((c) => c.decision === 'would_reimport')
    if (mode === 'dry_run') {
      todo.forEach((c) => this.repo.addGuardEvent('would_reimport', c.email, c.reason, '干跑：满足重新导入条件'))
    } else if (todo.length > 0) {
      this.trigger(todo, result, at)
    }
    this.lastResult = result
    this.repo.setSetting(LAST_KEY, result)
    return result
  }

  /**
   * 「检查完成」日志：只在服务启动后的第一次检查、或 error 数量与上一轮不同时记录。
   * 无变化的检查不写日志，避免挤掉重要事件；最近一次检查的摘要另存（LAST_KEY）。
   */
  private recordCheck(result: TickResult): void {
    const prev = this.lastResult ?? this.repo.getSetting<TickResult>(LAST_KEY)
    const changed = prev !== null && prev.errorCount !== result.errorCount
    if (this.startupLogged && !changed) return
    this.startupLogged = true
    const trend = prev ? `，上一轮 ${prev.errorCount} 个` : ''
    this.repo.addGuardEvent('check', null, null, `检查完成：sub2api 共 ${result.checked} 个账号，error ${result.errorCount} 个${trend}`)
  }

  /** 对单个 sub2api 的 error 账号做决定。 */
  private decide(a: Sub2apiAccount, s: GuardSettings, local: Map<string, { id: number; status: string }>, at: Date): Candidate {
    const base = {
      email: a.email ?? '', sub2apiAccountId: a.id, status: a.status, reason: a.errorReason, localAccountId: null as number | null,
    }
    const mk = (decision: Decision, detail: string, localAccountId: number | null = null): Candidate => ({
      ...base, localAccountId, decision, detail,
    })
    const reason = a.errorReason
    if (reason && ALERT_ONLY_REASONS.includes(reason)) return mk('alert_only', '需要人工处理，重新授权无效')
    if (!reason || !s.reasons.includes(reason)) return mk('ignored_reason', `原因 ${reason ?? '未知'} 不在自动处理名单`)
    const hit = a.email ? local.get(a.email.toLowerCase()) : undefined
    if (!hit) return mk('no_local', '本地没有该账号的凭据')
    const st = this.repo.getGuardState(hit.id)
    if (st?.paused || (st && st.attempts >= MAX_ATTEMPTS)) {
      if (st && !st.paused) this.repo.saveGuardState({ ...st, paused: true })
      return mk('gave_up', `已自动尝试 ${st?.attempts ?? MAX_ATTEMPTS} 次仍未恢复，需要人工处理`, hit.id)
    }
    if (st?.nextAllowedAt && new Date(st.nextAllowedAt) > at) return mk('cooldown', `冷却到 ${formatCst(st.nextAllowedAt)}（东八区）`, hit.id)
    return mk('would_reimport', '满足条件', hit.id)
  }

  /**
   * 守护正在或即将处理的 sub2api 账号 ID，补货把它们当作“恢复中”，不算缺口。只读，不触发守护。
   * 账号必须是 error、原因在自动处理名单内、本地有凭据，并且满足以下任一条件：
   * - 守护还没有尝试过它（尝试次数为 0）；
   * - 重新导入任务正在运行。
   * 守护已尝试过、任务结束后仍是 error 的账号，视为失败，不在其中。
   * 守护未启用、为干跑、已达每日上限，或超过 2 个检查间隔（至少 5 分钟）没有检查时，返回空集合。
   */
  recoverable(accounts: Sub2apiAccount[]): Set<string> {
    const s = this.getSettings()
    const none = new Set<string>()
    if (!s.enabled || s.mode !== 'auto') return none
    const at = this.now()
    const dayAgo = new Date(at.getTime() - 86_400_000).toISOString()
    if (this.repo.countGuardEventsSince('trigger', dayAgo) >= s.dailyLimit) return none
    const last = this.status().lastTickAt
    if (last && at.getTime() - Date.parse(last) > Math.max(2 * s.intervalMinutes, 5) * 60_000) return none
    const errors = accounts.filter((a) => a.status === 'error')
    const local = this.repo.findByEmails(errors.flatMap((a) => (a.email ? [a.email] : [])))
    const busy = this.runner.currentJobId() !== null
    const out = new Set<string>()
    for (const a of errors) {
      const c = this.decide(a, s, local, at)
      if (c.localAccountId === null || !['would_reimport', 'cooldown'].includes(c.decision)) continue
      if (busy || (this.repo.getGuardState(c.localAccountId)?.attempts ?? 0) === 0) out.add(a.id)
    }
    return out
  }

  /** sub2api 中已恢复正常的邮箱（其全部账号都不是 error），清除守护状态，下次出问题重新计数。 */
  private resetHealthy(accounts: Sub2apiAccount[]): void {
    const broken = new Set(accounts.filter((a) => a.status === 'error' && a.email).map((a) => a.email!.toLowerCase()))
    const healthy = new Set(accounts.filter((a) => a.email && !broken.has(a.email.toLowerCase())).map((a) => a.email!.toLowerCase()))
    for (const st of this.repo.listGuardStates()) {
      const view = this.repo.getView(st.accountId)
      if (!view || healthy.has(view.email.toLowerCase())) this.repo.deleteGuardState(st.accountId)
    }
  }

  /** 被封、未验证只告警；同一账号同一原因 24 小时内只记一次。 */
  private recordAlerts(candidates: Candidate[]): void {
    const dayAgo = new Date(this.now().getTime() - 86_400_000).toISOString()
    const recent = this.repo.listGuardEvents(300).filter((e) => e.kind === 'alert' && e.at >= dayAgo)
    for (const c of candidates.filter((x) => x.decision === 'alert_only')) {
      if (recent.some((e) => e.email === c.email && e.reason === c.reason)) continue
      this.repo.addGuardEvent('alert', c.email, c.reason, c.detail)
    }
  }

  private trigger(todo: Candidate[], result: TickResult, at: Date): void {
    const ids = todo.map((c) => c.localAccountId as number)
    let jobId: number
    try {
      jobId = this.runner.start({ ids })
    } catch (e) {
      const busy = e instanceof JobAlreadyRunningError || e instanceof NothingToRunError
      result.skippedReason = busy ? '已有任务在运行，本轮跳过' : errText(e)
      todo.forEach((c) => { c.decision = 'limit'; c.detail = result.skippedReason ?? '' })
      this.repo.addGuardEvent('busy', null, null, result.skippedReason)
      return
    }
    for (const c of todo) {
      const id = c.localAccountId as number
      const st = this.repo.getGuardState(id)
      const attempts = (st?.attempts ?? 0) + 1
      const wait = BACKOFF_MINUTES[Math.min(attempts, MAX_ATTEMPTS) - 1]
      this.repo.saveGuardState({
        accountId: id, attempts, nextAllowedAt: new Date(at.getTime() + wait * 60_000).toISOString(),
        paused: false, lastAlertReason: st?.lastAlertReason ?? null,
      })
      c.decision = 'triggered'
      c.detail = `第 ${attempts}/${MAX_ATTEMPTS} 次尝试（任务 #${jobId}）`
      this.repo.addGuardEvent('trigger', c.email, c.reason, c.detail)
    }
    void this.runner.whenIdle().then(() => this.afterJob(todo))
  }

  /** 任务结束后记录结果；连续多次整批失败时记录事件并通知，不关闭守护。 */
  private afterJob(todo: Candidate[]): void {
    let failed = 0
    for (const c of todo) {
      const v = c.localAccountId ? this.repo.getView(c.localAccountId) : null
      const ok = v?.status === 'imported'
      if (!ok) failed += 1
      this.repo.addGuardEvent(ok ? 'reimported' : 'reimport_failed', c.email, c.reason, ok ? '已重新导入，等待下次检查确认恢复' : `${v?.status ?? '未知'}：${v?.error ?? ''}`)
    }
    const meta = this.repo.getSetting<GuardMeta>(META_KEY) ?? { consecutiveFailedJobs: 0 }
    meta.consecutiveFailedJobs = failed === todo.length ? meta.consecutiveFailedJobs + 1 : 0
    if (meta.consecutiveFailedJobs >= MAX_CONSECUTIVE_FAILED_JOBS) {
      const text = `连续 ${MAX_CONSECUTIVE_FAILED_JOBS} 次自动重新导入全部失败，守护保持开启，请检查转换站、代理和验证码服务`
      meta.consecutiveFailedJobs = 0
      this.repo.addGuardEvent('repeated_failure', null, null, text)
      const at = this.now()
      if (this.notify && (!meta.lastNotifiedAt || at.getTime() - Date.parse(meta.lastNotifiedAt) >= NOTIFY_INTERVAL_MS)) {
        meta.lastNotifiedAt = at.toISOString()
        void this.notify('【守护告警】' + text, 'guard-' + at.getTime()).catch(() => {})
      }
    }
    this.repo.setSetting(META_KEY, meta)
  }
}

/** ISO 时间转东八区 `YYYY-MM-DD HH:mm:ss`，用于写进给人看的说明。 */
export function formatCst(iso: string): string {
  return new Date(new Date(iso).getTime() + 8 * 3_600_000).toISOString().replace('T', ' ').slice(0, 19)
}

/** 同邮箱多个 error 账号只留第一个，避免同一邮箱重复触发。 */
function firstPerEmail(list: Sub2apiAccount[]): Sub2apiAccount[] {
  const seen = new Set<string>()
  return list.filter((a) => {
    const key = (a.email ?? a.id).toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
