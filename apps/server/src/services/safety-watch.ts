import type { Sub2apiAccount, Sub2apiClient } from '../clients/sub2api-client'
import type { Repository } from '../db/repository'

/**
 * 安全拦截监测：上游账号短时间内集中返回「Potentially unintended activity」时发飞书告警，并暂停该账号的调度。
 *
 * - 与凭据守护相互独立，固定每分钟检查一次；默认关闭。
 * - 出错分组里没有其他可调度账号时只告警，不暂停。
 * - 不自动恢复调度。恢复后只统计新的报错，旧报错不会再次触发暂停。
 * @author wangzhong
 */
export interface SafetySettings {
  enabled: boolean
  autoPause: boolean
  threshold: number
  windowMinutes: number
}

export const DEFAULT_SAFETY_SETTINGS: SafetySettings = { enabled: false, autoPause: true, threshold: 5, windowMinutes: 5 }

export type SafetyAction = 'paused' | 'alerted' | 'quiet'

export interface SafetyHit {
  accountId: string
  accountName: string
  count: number
  firstAt: string
  lastAt: string
  action: SafetyAction
  detail: string
}

export interface SafetyResult {
  at: string
  hits: SafetyHit[]
  error: string | null
}

export class SafetySettingsError extends Error {}

const KEYWORD = 'Potentially unintended activity'
const PAGE_SIZE = 200
const MAX_PAGES = 10
/** 同一账号只告警（未暂停）时，重复通知的最短间隔。 */
const REALERT_MS = 30 * 60_000
const SETTINGS_KEY = 'safetyWatch'
const STATE_KEY = 'safetyWatchState'

interface ErrorRow {
  account_id?: number | string | null
  account_name?: string
  group_id?: number | string | null
  message?: string
  created_at: string
}

/** 每个账号：handledAt 之前的报错不再统计；alertedAt 用于限制重复告警。 */
type State = Record<string, { handledAt?: string; alertedAt?: string }>

export function normalizeSafetySettings(input: unknown): SafetySettings {
  const m = { ...DEFAULT_SAFETY_SETTINGS, ...((input ?? {}) as Partial<SafetySettings>) }
  const int = (v: unknown, name: string, max: number): number => {
    if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > max) {
      throw new SafetySettingsError(`${name} 必须是 1–${max} 的整数`)
    }
    return v as number
  }
  if (typeof m.enabled !== 'boolean' || typeof m.autoPause !== 'boolean') {
    throw new SafetySettingsError('enabled 和 autoPause 必须是布尔值')
  }
  return {
    enabled: m.enabled,
    autoPause: m.autoPause,
    threshold: int(m.threshold, 'threshold', 1000),
    windowMinutes: int(m.windowMinutes, 'windowMinutes', 60),
  }
}

export class SafetyWatch {
  private timer: NodeJS.Timeout | null = null
  private ticking = false
  private lastResult: SafetyResult | null = null

  constructor(
    private readonly repo: Repository,
    private readonly sub2api: Sub2apiClient,
    private readonly now: () => Date = () => new Date(),
    private readonly notify?: (text: string, id: string) => Promise<void>,
  ) {}

  getSettings(): SafetySettings {
    return { ...DEFAULT_SAFETY_SETTINGS, ...(this.repo.getSetting<Partial<SafetySettings>>(SETTINGS_KEY) ?? {}) }
  }

  saveSettings(input: unknown): SafetySettings {
    const settings = normalizeSafetySettings(input)
    this.repo.setSetting(SETTINGS_KEY, settings)
    return settings
  }

  status(): { notifyReady: boolean; lastResult: SafetyResult | null } {
    return { notifyReady: Boolean(this.notify), lastResult: this.lastResult }
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      if (this.getSettings().enabled && !this.ticking) void this.tick()
    }, 60_000)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** 执行一轮检查。失败时不抛出，写进结果和守护日志。 */
  async tick(): Promise<SafetyResult> {
    if (this.ticking) throw new Error('安全拦截监测正在检查中')
    this.ticking = true
    const result: SafetyResult = { at: this.now().toISOString(), hits: [], error: null }
    try {
      result.hits = await this.check(this.getSettings())
    } catch (e) {
      result.error = e instanceof Error ? e.message : String(e)
      // 同一个错误连续出现时只记一次，避免挤掉其他日志
      if (this.lastResult?.error !== result.error) this.repo.addGuardEvent('safety_error', null, null, result.error)
    } finally {
      this.ticking = false
    }
    this.lastResult = result
    return result
  }

  private async check(s: SafetySettings): Promise<SafetyHit[]> {
    const rows = await this.recentBlocks(this.now().getTime() - s.windowMinutes * 60_000)
    const state = this.repo.getSetting<State>(STATE_KEY) ?? {}
    const byAccount = new Map<string, ErrorRow[]>()
    for (const r of rows) {
      if (r.account_id === null || r.account_id === undefined) continue
      const id = String(r.account_id)
      const handled = state[id]?.handledAt
      if (handled && Date.parse(r.created_at) <= Date.parse(handled)) continue
      byAccount.set(id, [...(byAccount.get(id) ?? []), r])
    }
    const over = [...byAccount].filter(([, list]) => list.length >= s.threshold)
    if (over.length === 0) return []

    const accounts = await this.sub2api.listAllAccounts()
    const hits: SafetyHit[] = []
    for (const [id, list] of over) {
      hits.push(await this.handle(id, list, accounts, s, state))
    }
    this.repo.setSetting(STATE_KEY, state)
    return hits
  }

  /** 读取时间窗内的安全拦截记录。接口按时间倒序返回，读到窗口之外即停止。 */
  private async recentBlocks(since: number): Promise<ErrorRow[]> {
    const out: ErrorRow[] = []
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const q = new URLSearchParams({ q: KEYWORD, time_range: '1h', view: 'all', page: String(page), page_size: String(PAGE_SIZE) })
      const data = (await this.sub2api.getOps(`errors?${q}`)) as { items?: ErrorRow[]; errors?: ErrorRow[] } | null
      const items = data?.items ?? data?.errors ?? []
      const inWindow = items.filter((r) => Date.parse(r.created_at) >= since)
      out.push(...inWindow.filter((r) => r.message?.includes(KEYWORD)))
      if (items.length < PAGE_SIZE || inWindow.length < items.length) break
    }
    return out
  }

  private async handle(id: string, list: ErrorRow[], accounts: Sub2apiAccount[], s: SafetySettings, state: State): Promise<SafetyHit> {
    const times = list.map((r) => r.created_at).sort((a, b) => Date.parse(a) - Date.parse(b))
    const account = accounts.find((a) => a.id === id)
    const hit: SafetyHit = {
      accountId: id, accountName: account?.name || list[0].account_name || `#${id}`, count: list.length,
      firstAt: times[0], lastAt: times[times.length - 1], action: 'quiet', detail: '',
    }
    const at = this.now()
    if (account && !account.schedulable) {
      hit.detail = '账号调度已暂停'
      return hit
    }
    const reason = this.keepReason(account, list, accounts, s)
    if (!reason) {
      try {
        await this.sub2api.setSchedulable(id, false)
        account!.schedulable = false
        state[id] = { handledAt: at.toISOString() }
        hit.action = 'paused'
        hit.detail = '已暂停调度，确认正常后请手动恢复'
      } catch (e) {
        hit.detail = `暂停调度失败：${e instanceof Error ? e.message : String(e)}`
      }
    } else {
      hit.detail = `未暂停：${reason}`
    }
    if (hit.action !== 'paused') {
      const last = state[id]?.alertedAt
      if (last && at.getTime() - Date.parse(last) < REALERT_MS) return hit
      state[id] = { ...state[id], alertedAt: at.toISOString() }
      hit.action = 'alerted'
    }
    await this.report(hit, s)
    return hit
  }

  /** 返回不能暂停的原因；可以暂停时返回 null。 */
  private keepReason(account: Sub2apiAccount | undefined, list: ErrorRow[], accounts: Sub2apiAccount[], s: SafetySettings): string | null {
    if (!s.autoPause) return '自动暂停未开启'
    if (!account) return '账号列表里找不到该账号'
    const groups = new Set(list.flatMap((r) => (r.group_id ? [String(r.group_id)] : account.groups.map((g) => g.id))))
    for (const groupId of groups) {
      const others = accounts.some((a) => a.id !== account.id && a.enabled && a.groups.some((g) => g.id === groupId))
      if (!others) {
        const name = account.groups.find((g) => g.id === groupId)?.name ?? `#${groupId}`
        return `分组 ${name} 没有其他可调度账号`
      }
    }
    return null
  }

  private async report(hit: SafetyHit, s: SafetySettings): Promise<void> {
    const cst = (iso: string) => new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(11, 19)
    const text = `账号 #${hit.accountId} ${hit.accountName} 在 ${s.windowMinutes} 分钟内被安全拦截 ${hit.count} 次`
      + `（${cst(hit.firstAt)}–${cst(hit.lastAt)}，东八区）。${hit.detail}`
    this.repo.addGuardEvent(hit.action === 'paused' ? 'safety_pause' : 'safety_alert', hit.accountName, null, text)
    if (!this.notify) return
    try {
      await this.notify('【安全拦截告警】' + text, `safety-${hit.accountId}-${this.now().getTime()}`)
    } catch (e) {
      this.repo.addGuardEvent('safety_error', hit.accountName, null, `飞书通知失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }
}
