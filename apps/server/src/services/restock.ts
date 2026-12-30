import type { Complainant } from './complaint'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { CheckoutError, defaultShops, parseShopUrl, type Product, type Shop, type ShopInfo } from '../clients/ldxp-shop'
import type { Feishu } from '../clients/feishu'
import type { AccountUsage, Sub2apiClient } from '../clients/sub2api-client'
import type { Repository } from '../db/repository'
import { parseAccountLines } from '../lib/parse-accounts'
import { errText, noopLog, type Log } from '../lib/log'
import { ShortageAlert, type Cause, type Observation } from './restock-alert'
import { list, obj } from '../lib/raw'
import type { GuardService } from './guard'
import type { JobRunner } from './job-runner'
import { planConcurrency, resetChanges, type Change, type Member } from './restock-boost'
import { effectiveRule, validWindows, type TimeWindow } from './restock-schedule'

export interface Rule {
  group: string
  targetConcurrency?: number | null
  excludeDegraded?: boolean
  enabled: boolean
  min: number
  target: number
  limit: number
  price: number
  plan: number
  /** 仅按并发的规则可用。重叠时取最小目标并发。 */
  windows?: TimeWindow[]
  /** 目标并发不够时，先提高现有账号并发（仅按并发的规则）。 */
  boost?: boolean
  maxConcurrency?: number
}
/** 下单店铺。列表顺序即优先级，第一项最优先。 */
export interface ShopConfig extends ShopInfo {
  enabled: boolean
}
/** 人工选定的商品。商品编号一致且标题未变才有效，清单顺序即优先级。 */
export interface Chosen {
  shop: string
  key: string
  title: string
}
export interface Settings {
  enabled: boolean
  dryRun: boolean
  interval: number
  budget: number
  /** 质检失败后自动提交售后，缺省开启。另需在 .env 配置邮箱和查询密码。 */
  autoComplaint?: boolean
  /** 质保期内账号降智率（百分数）超过该值时提交售后，缺省 0：出现一次降智就提交。 */
  complaintThreshold?: number
  rules: Rule[]
  shops?: ShopConfig[]
  picks?: Chosen[]
}
const defaults: Settings = { enabled: false, dryRun: true, interval: 60, budget: 500, rules: [] }
/** 自动核查适用的人工核对原因。店铺已关闭订单和金额不符不在其中。 */
const RECHECKABLE = /人工验证|需人工核对|交付格式异常|付款后发货或导入等待超时|未确认支付或发货|同邮箱账号|本地账号重复/
type State = 'creating' | 'waiting' | 'paid' | 'importing' | 'testing' | 'review' | 'done' | 'closed'
interface Purchase {
  id: string
  group: string
  name: string
  created: number
  shop?: string
  key: string
  title: string
  minutes: number
  quantity: number
  price: number
  amount: number
  channel: string
  trade: string
  password: string
  url: string
  plan: number
  state: State
  message: string
  notified: boolean
  local: number[]
  checks: { account: string; passed?: boolean }[]
  testingAt?: number
  /** 质保期监控的售后进度：done 表示不再处理；数字是失败次数。 */
  complaint?: 'done' | number
  remaining?: number
}
const active = (o: Purchase) => o.state !== 'done' && o.state !== 'closed'
// 按整单分数计算，含正负 5% 两个边界，不把不足一分的上限向上舍入。
function checkAmount(quoted: number, actual: number, unitCap: number, remainingBudget: number) {
  if (!Number.isSafeInteger(actual) || actual <= 0) return '店铺未返回有效金额'
  if (Math.abs(actual - quoted) * 100 > quoted * 5) return '订单金额偏差超过 5%'
  if (actual > unitCap) return '应付金额超过最高单价限制'
  if (actual > remainingBudget) return '应付金额超过每日预算'
  return null
}
const dayStart = () => Math.floor((Date.now() + 28800000) / 86400000) * 86400000 - 28800000
const numberIn = (n: number, low: number, high: number) => Number.isSafeInteger(n) && n >= low && n <= high
const money = (n: number) => typeof n === 'number' && n > 0 && n <= 1e7 && Math.round(n * 100) / 100 === n

function validate(s: Settings) {
  if (
    !s ||
    typeof s.enabled !== 'boolean' ||
    typeof s.dryRun !== 'boolean' ||
    (s.autoComplaint !== undefined && typeof s.autoComplaint !== 'boolean') ||
    (s.complaintThreshold !== undefined && !(typeof s.complaintThreshold === 'number' && s.complaintThreshold >= 0 && s.complaintThreshold < 100)) ||
    !money(s.budget) ||
    !numberIn(s.interval, 30, 86400) ||
    !Array.isArray(s.rules) ||
    s.rules.length > 100 ||
    new Set(s.rules.map((r) => r.group)).size !== s.rules.length
  )
    throw Error('请检查预算、间隔或重复分组')
  if (s.shops !== undefined) {
    const t = s.shops
    if (
      !Array.isArray(t) ||
      t.length < 1 ||
      t.length > 10 ||
      new Set(t.map((x) => x?.token)).size !== t.length ||
      t.some(
        (x) =>
          !x ||
          typeof x.token !== 'string' ||
          !/^[\w-]{3,80}$/.test(x.token) ||
          typeof x.nickname !== 'string' ||
          !x.nickname.trim() ||
          x.nickname.length > 60 ||
          typeof x.enabled !== 'boolean',
      )
    )
      throw Error('店铺清单无效')
    if (!t.some((x) => x.enabled)) throw Error('至少启用一个店铺')
  }
  if (s.picks !== undefined) {
    const t = s.picks
    if (
      !Array.isArray(t) ||
      t.length > 50 ||
      new Set(t.map((x) => x?.shop + '/' + x?.key)).size !== t.length ||
      t.some(
        (x) =>
          !x ||
          typeof x.shop !== 'string' ||
          !/^[\w-]{3,80}$/.test(x.shop) ||
          typeof x.key !== 'string' ||
          !/^[\w-]{3,80}$/.test(x.key) ||
          typeof x.title !== 'string' ||
          !x.title.trim() ||
          x.title.length > 300,
      )
    )
      throw Error('人工选定清单无效')
  }
  for (const r of s.rules) {
    if (
      typeof r.group !== 'string' ||
      !/^[1-9]\d*$/.test(r.group) ||
      typeof r.enabled !== 'boolean' ||
      (r.excludeDegraded !== undefined && typeof r.excludeDegraded !== 'boolean') ||
      (r.targetConcurrency != null
        ? !numberIn(r.targetConcurrency, 1, 10000000)
        : !numberIn(r.min, 1, 10000) || !numberIn(r.target, r.min, 10000)) ||
      !numberIn(r.limit, 1, 99) ||
      !money(r.price) ||
      !numberIn(r.plan, 0, Number.MAX_SAFE_INTEGER)
    )
      throw Error('分组、数量、计划或单价无效')
    if (r.windows !== undefined && (!validWindows(r.windows) || (r.windows.length && r.targetConcurrency == null)))
      throw Error('时间段无效')
    if (
      (r.boost !== undefined && typeof r.boost !== 'boolean') ||
      (r.boost && (r.targetConcurrency == null || !numberIn(r.maxConcurrency as number, 1, 1000)))
    )
      throw Error('单账号最大并发无效')
  }
}

// Sub2API 用 0 / null 表示统计窗口内没有样本。只有明确的降智证据才扣减容量。
function noSamples(perf: Record<string, unknown> | undefined) {
  return perf?.quality_samples === 0 && perf.degradation_percent === null
}

/** 7 天用量达到此百分比后，Sub2API 调度器暂停账号；补货不再计入它的并发。 */
export const WEEKLY_PAUSE_PERCENT = 95
const SNAPSHOT_STALE_MS = 2 * 3600_000

/**
 * 与 Sub2API 调度器的自动暂停规则一致：窗口已重置时不算耗尽；
 * 快照超过 2 小时未更新且没有未来的重置时间时，也不算耗尽。
 */
export function weeklyExhausted(usage: AccountUsage | null | undefined, now = Date.now()) {
  const w = usage?.sevenDay
  if (!w || w.percent < WEEKLY_PAUSE_PERCENT) return false
  const reset = w.resetAt ? Date.parse(w.resetAt) : NaN
  const resetPending = Number.isFinite(reset) && reset > now
  if (Number.isFinite(reset) && !resetPending) return false
  const updated = usage?.updatedAt ? Date.parse(usage.updatedAt) : NaN
  return !(Number.isFinite(updated) && now - updated >= SNAPSHOT_STALE_MS && !resetPending)
}

export function healthy(perf: Record<string, unknown> | undefined) {
  if (perf?.statistics_status && perf.statistics_status !== 'ready') throw Error('质量数据过期')
  if (perf?.paused === true) return false
  if (perf?.paused === false && noSamples(perf)) return true
  if (
    perf?.paused !== false ||
    typeof perf.quality_samples !== 'number' ||
    !Number.isSafeInteger(perf.quality_samples) ||
    perf.quality_samples <= 0 ||
    typeof perf.degradation_percent !== 'number' ||
    !Number.isFinite(perf.degradation_percent) ||
    perf.degradation_percent < 0 ||
    perf.degradation_percent > 100
  )
    throw Error('质量数据不完整')
  const cfg = obj(perf.config),
    bounds = obj(cfg.degradation)
  const pct = perf.degradation_percent
  if (cfg.enabled === true && (typeof bounds.min === 'number' || typeof bounds.max === 'number'))
    return !((typeof bounds.min === 'number' && pct < bounds.min) || (typeof bounds.max === 'number' && pct > bounds.max))
  return pct === 0
}

/**
 * 人工选定的商品排在最前，顺序同选定清单，其余商品保持原顺序。
 * 商品编号一致且标题未变才有效。商品下架或标题改变时，该条记入 stale，不参与下单。
 */
export function withPicks(products: Product[], picks: Chosen[]) {
  const first: Product[] = []
  const stale: Chosen[] = []
  for (const k of picks) {
    const p = products.find((x) => x.shop === k.shop && x.key === k.key)
    if (p && p.title === k.title) first.push(p)
    else stale.push(k)
  }
  return { products: [...first, ...products.filter((p) => !first.includes(p))], picked: new Set(first), stale }
}

/** 车次等级，越小越优先：头车 0，二车 1，三车 2，标题没写车次 3。 */
export function carRank(title: string) {
  const i = ['头车', '二车', '三车'].findIndex((k) => title.includes(k))
  return i < 0 ? 3 : i
}

/**
 * 踢号时间（分钟），越大越优先：标题写「不踢」或「长效」得最大值，
 * 写「N 分钟/小时/天后踢」得 N 对应的分钟数，写了「踢」但没写时间得 0，没写踢号信息得 -1。
 */
export function kickMinutes(title: string) {
  const s = title.normalize('NFKC').toLowerCase().replace(/\s/g, '')
  if (/不(?:会|被)?踢|长效/.test(s)) return Number.MAX_SAFE_INTEGER
  if (!s.includes('踢')) return -1
  const m = s.match(/(半个?小时|一小时|两小时|\d+(?:\.\d+)?)(小时|h|分钟|min|分|天|日)?后?踢/)
  if (!m) return 0
  if (m[1].startsWith('半')) return 30
  if (m[1] === '一小时') return 60
  if (m[1] === '两小时') return 120
  const unit = m[2] ?? ''
  return Math.floor(parseFloat(m[1]) * (/小时|h/.test(unit) ? 60 : /天|日/.test(unit) ? 1440 : 1))
}

type ShopPort = Pick<Shop, 'catalog' | 'prepare' | 'buy' | 'delivery' | 'inspect'>
type Bot = Pick<Feishu, 'send' | 'ready'>
/** 补货检查抛错时的报警原因。 */
function failureCause(message: string): Cause {
  if (message === '超过预算') return { kind: 'budget', reason: '今日预算不够', action: '提高每日预算，或等次日预算重置' }
  if (message === '分组不可用') return { kind: 'config', reason: '分组不可用', action: '检查 Sub2API 分组是否停用或删除' }
  if (message === '联系方式不符合商品要求')
    return { kind: 'config', reason: message, action: '修改 RESTOCK_CONTACT 并重启' }
  return { kind: 'query', reason: message || '监控或店铺查询失败', action: '查看 cpr 日志，检查 Sub2API 运维监控和店铺接口' }
}

export class Restock {
  private timer?: NodeJS.Timeout
  private running?: Promise<void>
  private stopping = false
  private next = 0
  private version = 0
  private products: Product[] = []
  private lastScan = 0
  private decisions: Record<string, { message: string; available?: number; at: number }> = {}
  constructor(
    private repo: Repository,
    private client: Sub2apiClient,
    private runner: JobRunner,
    private shop: ShopPort,
    private bot: Bot,
    private contact: string,
    private log: Log = noopLog,
    private guard?: Pick<GuardService, 'recoverable'>,
    private complainant?: Pick<Complainant, 'file'>,
  ) {
    this.alert = new ShortageAlert(repo, bot, log)
  }
  private readonly alert: ShortageAlert
  private lastNote = new Map<string, string>()
  private lastDelivery = new Map<string, string>()
  private lastTune = new Map<string, string>()

  private perAccount() {
    return this.repo.getSetting<{ concurrencyLimit?: number }>('import')?.concurrencyLimit ?? null
  }

  private settings(): Settings {
    const s = this.repo.getSetting<Settings>('restock') ?? defaults
    return { ...s, autoComplaint: s.autoComplaint ?? true, complaintThreshold: s.complaintThreshold ?? 0, shops: s.shops ?? defaultShops.map((x) => ({ ...x, enabled: true })), picks: s.picks ?? [] }
  }
  /** 启用的店铺，按优先级排列。 */
  private activeShops(): ShopInfo[] {
    return this.settings()
      .shops!.filter((x) => x.enabled)
      .map(({ token, nickname }) => ({ token, nickname }))
  }
  /** 读取并确认店铺地址，返回可加入清单的店铺信息。只读，不下单。 */
  async inspectShop(url: string) {
    return this.shop.inspect(parseShopUrl(url))
  }
  save(s: Settings) {
    validate(s)
    if (s.enabled && !s.dryRun && (!this.bot.ready || !this.contact)) throw Error('请先配置飞书和购物联系方式')
    if (s.shops) {
      const kept = new Set(s.shops.map((x) => x.token))
      const busy = this.repo.purchases<Purchase>().find((o) => active(o) && !kept.has(o.shop ?? defaultShops[0].token))
      if (busy) throw Error('店铺 ' + (busy.shop ?? defaultShops[0].token) + ' 有未结订单，不能删除，可以先停用')
    }
    this.repo.setSetting('restock', s)
    this.log.info({ enabled: s.enabled, dryRun: s.dryRun, interval: s.interval, budget: s.budget, rules: s.rules.length }, '补货策略已保存')
    this.repo.setSetting('restock-splits', {})
    this.version++
    this.next = 0
  }
  view() {
    const orders = this.repo.purchases<Purchase>(true)
    return {
      settings: this.settings(),
      perAccount: this.perAccount(),
      ready: this.bot.ready && !!this.contact,
      complaintReady: !!this.complainant,
      busy: !!this.running,
      products: this.products,
      lastScan: this.lastScan,
      decisions: this.decisions,
      // 当前由时间段决定的目标，供页面显示。
      schedule: Object.fromEntries(this.settings().rules.map((r) => [r.group, effectiveRule(r).note.replace(' · ', '')])),
      spent: orders.filter((o) => o.created >= dayStart() || active(o)).reduce((sum, o) => sum + o.amount, 0),
      orders: orders.map((full) => {
        const { password, checks, local, plan, ...o } = full
        const missingLink = o.state === 'review' && o.trade && !o.url && o.message === '订单金额与预期不符，暂停付款'
        return {
          ...o,
          canRecheck: this.recheckable(full),
          message: missingLink ? '原付款链接未保存，请到店铺核对原单' : o.message,
          url: o.state === 'waiting' ? o.url : '',
        }
      }),
    }
  }
  sources() {
    return this.client.qualitySources()
  }

  async scan() {
    const products = (await this.shop.catalog(this.activeShops())).sort(
      (a, b) =>
        a.priority - b.priority ||
        carRank(a.title) - carRank(b.title) ||
        b.minutes - a.minutes ||
        kickMinutes(b.title) - kickMinutes(a.title) ||
        a.price - b.price ||
        b.stock - a.stock ||
        a.key.localeCompare(b.key),
    )
    this.products = products.filter((p) => /team/i.test(p.title))
    this.lastScan = Date.now()
    const shops: Record<string, string> = {}
    for (const p of products) {
      const n = (shops[p.shop] ??= '0/0').split('/').map(Number)
      shops[p.shop] = n[0] + (p.reason ? 0 : 1) + '/' + (n[1] + 1)
    }
    this.log.info({ shops }, '店铺扫描完成（各店铺 合格数/商品数）')
    return products
  }
  close(id: string) {
    if (this.running) throw Error('检查中，请稍后再试')
    const o = this.repo.purchases<Purchase>().find((x) => x.id === id)
    if (!o || !['review', 'waiting'].includes(o.state)) throw Error('订单状态不允许关闭')
    this.split(o.group, 0)
    this.change(o, 'closed', '人工核对后解除占用')
  }
  /** 可以自动核查的人工核对订单：已有店铺订单号，账号尚未导入，原因是可重试的取货或交付问题。 */
  private recheckable(o: Purchase) {
    return o.state === 'review' && !!o.trade && !o.local?.length && RECHECKABLE.test(o.message)
  }
  /**
   * 恢复自动处理。适用两种人工核对订单：
   * - 自动核查（见 RECHECKABLE）：回到等待付款，重新向店铺取货并计时 30 分钟，不重复发飞书通知。
   * - 账号已取回，但导入或分组核对失败：回到导入核对，账号已在目标分组时继续质检。
   */
  resume(id: string) {
    if (this.running) throw Error('检查中，请稍后再试')
    const o = this.repo.purchases<Purchase>().find((x) => x.id === id)
    if (o?.state === 'review' && o.local?.length && o.message.includes('导入、分组核对')) {
      this.change(o, 'importing', '已恢复，重新核对导入和分组')
      o.notified = true
      this.repo.savePurchase(o, true)
      // 账号还没导入成功时，先用采购分组重新跑导入任务，再核对。
      const failed = o.local.filter((id) => ['import_failed', 'auth_failed', 'free_only'].includes(this.repo.getView(id)?.status ?? ''))
      if (failed.length && this.runner.currentJobId() === null)
        try {
          this.runner.start({ ids: failed, purchaseGroup: o.group })
        } catch (e) {
          this.log.warn({ order: o.id, error: errText(e) }, '恢复时启动导入任务失败，等待下一轮核对')
        }
      this.next = 0
      return
    }
    if (!o || !this.recheckable(o))
      throw Error('订单状态不允许恢复')
    o.created = Date.now()
    this.change(o, 'waiting', '已恢复自动取货，等待店铺确认付款')
    o.notified = true
    this.repo.savePurchase(o, true)
    this.next = 0
  }
  // 一次触发可以拆成多笔。只有前一单质检通过才放行下一笔。
  private split(group: string, remaining: number) {
    const splits = this.repo.getSetting<Record<string, number>>('restock-splits') ?? {}
    splits[group] = remaining
    this.repo.setSetting('restock-splits', splits)
  }

  private change(o: Purchase, state: State, message: string) {
    if (state === 'done' || state === 'review') this.split(o.group, state === 'done' ? (o.remaining ?? 0) : 0)
    o.state = state
    o.message = message
    o.notified = false
    this.repo.savePurchase(o, active(o))
    this.log.info({ order: o.id, group: o.group, trade: o.trade, state, shop: o.shop }, '订单状态：' + message)
  }
  private async notify(o: Purchase) {
    if (o.notified || !['waiting', 'review', 'done'].includes(o.state)) return
    const quote = o.price * o.quantity
    const text = [
      o.name + ' · ' + o.message,
      o.title,
      '数量 ' + o.quantity + ' · ' + o.channel,
      '标题承诺降智质保 ' + o.minutes + ' 分钟，请核对实际售后条款',
      // 编号 = 店铺订单号后 2 位 + 标价的整数元，便于付款时核对。
      o.trade ? '编号 ' + o.trade.slice(-2) + Math.floor(quote / 100) : '未取得店铺订单号 · 本地记录 ' + o.id,
    ].join('\n')
    try {
      const title = o.state === 'waiting' ? 'Sub2API 自动补货' : 'Sub2API 自动补货结果'
      await this.bot.send(text, o.id + '-' + o.state + (o.complaint ? '-c' + o.complaint : ''), o.state === 'waiting' ? o.url : undefined, title)
      o.notified = true
      this.repo.savePurchase(o, active(o))
      this.log.info({ order: o.id, trade: o.trade, state: o.state }, '飞书通知已发送')
    } catch (e) {
      /* 下次轮询只重发通知，不重复下单 */
      this.log.warn({ order: o.id, trade: o.trade, state: o.state, error: errText(e) }, '飞书通知发送失败，下次重试')
    }
  }

  start() {
    if (this.timer) return
    const s = this.settings()
    this.log.info(
      { enabled: s.enabled, dryRun: s.dryRun, interval: s.interval, rules: s.rules.length, feishu: this.bot.ready, contact: !!this.contact },
      '补货服务已启动',
    )
    this.timer = setInterval(() => {
      void this.tick(false).catch((e) => this.log.warn({ error: errText(e) }, '补货轮询异常'))
    }, 15000)
    this.timer.unref()
  }
  async stop() {
    this.stopping = true
    clearInterval(this.timer)
    await this.running
  }
  tick(force = true) {
    if (!this.running)
      this.running = this.cycle(force).finally(() => {
        this.running = undefined
      })
    return this.running
  }
  /** 手动强制补货：只处理指定分组，忽略开关、检查间隔、缺口判断和订单占用；预算、单价上限仍然生效。 */
  async forceBuy(group: string) {
    if (!this.settings().rules.some((r) => r.group === group)) throw Error('分组没有补货规则')
    if (this.running) throw Error('检查中，请稍后再试')
    this.running = this.cycle(true, group).finally(() => {
      this.running = undefined
    })
    return this.running
  }
  private async cycle(force: boolean, only?: string) {
    const forced = only !== undefined
    const s = this.settings(),
      revision = this.version
    const blocked = new Set<string>()
    for (const o of this.repo.purchases<Purchase>(true)) {
      if (this.stopping) return
      if (active(o)) {
        blocked.add(o.group)
        try {
          await this.advance(o)
        } catch (e) {
          this.log.warn({ order: o.id, trade: o.trade, state: o.state, error: errText(e) }, '订单推进失败')
          // 店铺 403 多半是临时限流。付款前后 15 分钟内保持原状态，等待自动重试，不得立刻占用人工核对。
          const manual = e instanceof CheckoutError && e.message.includes('人工验证')
          if ((o.state === 'waiting' || o.state === 'paid') && Date.now() - o.created < 900000)
            o.message = manual ? '店铺暂时拒绝查询，稍后自动重试' : '订单查询异常，稍后重试'
          else
            this.change(o, 'review', manual ? '店铺要求人工验证，请到订单查询页核对并取货' : '需人工核对订单、导入或检测结果，请及时查看售后')
          this.repo.savePurchase(o, true)
        }
      }
      if (o.state === 'done') await this.watchWarranty(o, s)
      await this.notify(o)
    }
    if (!forced)
      await this.restoreConcurrency(s).catch((e) => this.log.warn({ error: errText(e) }, '恢复账号并发失败，下次重试'))
    if (!forced) {
      this.alert.keep(s.enabled && !s.dryRun ? s.rules.filter((r) => r.enabled).map((r) => r.group) : [])
      if (!s.enabled || (!force && Date.now() < this.next)) return
      this.next = Date.now() + s.interval * 1000
    }
    for (const r of s.rules) {
      if (this.stopping || revision !== this.version) return
      if (forced ? r.group !== only : !r.enabled) continue
      // 强制补货忽略时间段。
      const { rule, note: windowNote } = forced ? { rule: r, note: '' } : effectiveRule(r)
      const note = (text: string, available?: number) => {
        const message = text + windowNote
        this.decisions[r.group] = { message, available, at: Date.now() }
        if (this.lastNote.get(r.group) !== message) {
          this.lastNote.set(r.group, message)
          this.log.info({ group: r.group, available }, '补货决策：' + message)
        }
      }
      // 缺号报警只看自动补货；仅模拟和强制补货不计时。
      let stock: Observation['stock']
      const seen = (available: number, name: string, threshold: number) => {
        stock = { name, available, threshold, unit: rule.targetConcurrency == null ? '账号' : '并发' }
      }
      const watch = async (cause?: Cause) => {
        if (!forced && !s.dryRun) await this.alert.observe(r.group, { stock, cause })
      }
      try {
        // 等待付款期间也要调整并发，所以放在订单占用判断之前。
        if (!forced && rule.boost) await this.tune(rule, s.dryRun)
        if (!forced && blocked.has(r.group)) {
          note('订单占用，暂停新购')
          if (!s.dryRun) {
            const inv = await this.inventory(rule)
            seen(inv.available, inv.name, this.demand(rule).threshold)
            await watch(this.orderCause(r.group))
          }
          continue
        }
        const {
          available,
          name,
          target,
          threshold,
          product: p,
          quantity: planned,
          message,
          overBudget,
        } = await this.evaluate(rule, s.budget, forced, seen)
        if (!p) {
          if (available >= target && !forced) this.split(r.group, 0)
          note(message, available)
          await watch(
            this.orderCause(r.group) ??
              (overBudget
                ? { kind: 'budget', reason: '今日预算不够', action: '提高每日预算，或等次日预算重置' }
                : { kind: 'product', reason: '没有合格商品（无货、超过单价上限或起购量过大）', action: '检查店铺商品，调整单价上限或添加店铺' }),
          )
          continue
        }
        if (s.dryRun) {
          note('模拟 · ' + message, available)
          continue
        }
        if (!this.bot.ready || !this.contact) {
          note('飞书或联系方式缺失')
          await watch({ kind: 'config', reason: '飞书或联系方式缺失', action: '补全服务器 .env 并重启' })
          continue
        }
        if (r.plan && !(await this.sources()).some((x) => x.id === r.plan)) {
          note('指定质量计划不可用', available)
          await watch({ kind: 'config', reason: '指定质量计划不可用', action: '在补货策略里重新选择质量计划' })
          continue
        }
        this.log.info(
          { group: r.group, shop: p.shop, key: p.key, price: p.price, stock: p.stock, quantity: planned, forced },
          '已选商品，准备下单',
        )
        const checkout = await this.shop.prepare(p, planned, this.contact)
        const fresh = await this.inventory(rule)
        const quantity = forced ? planned : Math.min(planned, this.missing(rule, fresh.available))
        if ((!forced && fresh.available >= threshold) || quantity < p.min) {
          note('缺口变化，本轮跳过' + fresh.qualityNote, fresh.available)
          seen(fresh.available, fresh.name, threshold)
          await watch({ kind: 'product', reason: '缺口小于商品起购量', action: '检查店铺商品的起购量' })
          continue
        }
        if (revision !== this.version || this.stopping) return
        const o: Purchase = {
          id: randomUUID(),
          group: r.group,
          name,
          created: Date.now(),
          shop: p.shop,
          key: p.key,
          title: p.title,
          quantity,
          remaining:
            forced || rule.targetConcurrency != null ? 0 : Math.min(target - available, target - fresh.available) - quantity,
          price: p.price,
          amount: p.price * quantity,
          minutes: p.minutes,
          channel: checkout.channelName,
          trade: '',
          password: checkout.password,
          url: '',
          plan: r.plan,
          state: 'creating',
          message: '创建中',
          notified: false,
          local: [],
          checks: [],
        }
        this.repo.savePurchase(o, true, { since: dayStart(), budget: Math.round(s.budget * 100) })
        try {
          const result = await this.shop.buy(p, quantity, this.contact, checkout)
          o.trade = result.trade
          // 此时 SQLite 已预留本单标价。用店铺应付金额替换预留，不能再扣一次。
          const quoted = o.price * o.quantity
          const remaining = Math.round(this.settings().budget * 100) - (this.view().spent - quoted)
          const reason = checkAmount(quoted, result.amount, Math.round(r.price * 100) * o.quantity, remaining)
          o.url = result.url
          if (Number.isSafeInteger(result.amount) && result.amount > 0) o.amount = result.amount
          if (reason) this.change(o, 'review', reason + '，暂停付款')
          else this.change(o, 'waiting', '等待人工付款')
        } catch (e) {
          const reason =
            e instanceof CheckoutError
              ? e.message
              : e instanceof Error && e.name === 'TimeoutError'
                ? '店铺响应超时'
                : '下单结果未知'
          if (e instanceof CheckoutError) o.trade = e.trade
          this.log.warn({ order: o.id, group: o.group, trade: o.trade, error: errText(e) }, '下单失败或结果未知')
          this.change(o, 'review', reason + '，请先查单，不得重复支付')
        }
        note(o.message + fresh.qualityNote, fresh.available)
        await this.notify(o)
        seen(fresh.available, fresh.name, threshold)
        await watch(this.orderCause(r.group))
      } catch (e) {
        const message = e instanceof Error ? e.message : ''
        this.log.warn({ group: r.group, error: errText(e) }, '补货检查失败，本轮暂停')
        if (['质量数据过期', '质量数据不完整'].includes(message)) this.next = Math.min(this.next, Date.now() + 15000)
        note(
          [
            '质量数据过期',
            '质量数据不完整',
            '并发数据不完整',
            '监控快照过期',
            '监控未启用',
            '分组总数不一致',
            '分组不可用',
            '超过预算',
            '商品库存或价格变化',
            '商品发生变化',
            '联系方式不符合商品要求',
            '无付款渠道',
            '无付款身份',
          ].includes(message)
            ? message + '，本轮暂停'
            : '监控或店铺查询失败，本轮暂停',
        )
        await watch(failureCause(message))
      }
    }
  }

  private async tune(rule: Rule, dryRun: boolean) {
    const { changes } = await this.inventory(rule)
    if (!changes.length) return
    // 先记录再写入，中途失败时关闭开关仍能恢复。
    if (!dryRun && changes.some((c) => c.to > c.from))
      this.repo.setSetting('restock-boost', { ...this.boosted(), [rule.group]: rule.maxConcurrency! })
    await this.applyConcurrency(rule.group, changes, dryRun)
  }

  private boosted() {
    return this.repo.getSetting<Record<string, number>>('restock-boost') ?? {}
  }

  private async applyConcurrency(group: string, changes: Change[], dryRun: boolean) {
    const text = changes.map((c) => '#' + c.id + ' ' + c.from + '→' + c.to).join('，')
    if (dryRun) {
      if (this.lastTune.get(group) !== text) this.log.info({ group }, '模拟 · 调整账号并发：' + text)
      this.lastTune.set(group, text)
      return
    }
    for (const c of changes) await this.client.setConcurrency(c.id, c.to)
    this.log.info({ group }, '已调整账号并发：' + text)
  }

  /** 开关、规则或自动补货关闭后，把提高过的账号降回导入配置的并发。 */
  private async restoreConcurrency(s: Settings) {
    const flags = this.boosted()
    const base = this.perAccount()
    const off = Object.keys(flags).filter((g) => !s.enabled || !s.rules.some((r) => r.group === g && r.enabled && r.boost))
    if (!off.length || !base || s.dryRun) return
    const [all, groups] = [await this.client.listAllAccounts(), await this.client.listAccountGroups()]
    for (const group of off) {
      const members = all
        .filter((a) => groups.get(a.id)?.some((g) => g.id === group))
        .map((a) => ({ id: a.id, concurrency: a.concurrency ?? 0 }))
      const changes = resetChanges(members, base, flags[group])
      if (changes.length) await this.applyConcurrency(group, changes, false)
      delete flags[group]
      this.repo.setSetting('restock-boost', flags)
    }
  }

  private missing(rule: Rule, current: number) {
    if (rule.targetConcurrency == null) return rule.target - current
    const per = this.perAccount()
    return per ? Math.ceil((rule.targetConcurrency - current) / per) : Number(current < rule.targetConcurrency)
  }

  async preview(rule: Rule, budget: number) {
    validate({ ...defaults, budget, rules: [rule] })
    const effective = effectiveRule(rule)
    const result = await this.evaluate(effective.rule, budget)
    return { ...result, message: result.message + effective.note }
  }

  /** 目标值与触发补货的门槛；账号模式下拆单未补齐时门槛提高到目标。 */
  private demand(r: Rule) {
    const capacityMode = r.targetConcurrency != null
    const target = r.targetConcurrency ?? r.target
    const split = this.repo.getSetting<Record<string, number>>('restock-splits')?.[r.group] ?? 0
    return { capacityMode, target, split, threshold: capacityMode || split > 0 ? target : r.min }
  }

  /** 占住分组的未结订单；人工核对的订单优先报告。 */
  private orderCause(group: string): Cause | undefined {
    const open = this.repo.purchases<Purchase>().filter((o) => o.group === group && active(o))
    const o = open.find((x) => x.state === 'review') ?? open[0]
    if (!o) return undefined
    return {
      kind: 'order',
      reason: '订单 ' + (o.trade || o.id) + ' 占住分组：' + o.message,
      action:
        o.state === 'review'
          ? '到 cpr「采购订单」人工核对，处理完后解除占用'
          : o.state === 'waiting'
            ? '完成付款'
            : '到 cpr「采购订单」查看进度',
    }
  }

  private async evaluate(r: Rule, budget: number, forced = false, seen?: (available: number, name: string, threshold: number) => void) {
    const { available, name, qualityNote } = await this.inventory(r)
    const { capacityMode, target, split, threshold } = this.demand(r)
    seen?.(available, name, threshold)
    const base = { available, name, target, threshold, quantity: 0, product: null, overBudget: false }
    if (!forced && this.repo.purchases<Purchase>().some((o) => o.group === r.group))
      return { ...base, message: '原订单占用，暂停新购' + qualityNote }
    if (!forced && available >= threshold) return { ...base, message: '无需补货' + qualityNote }
    const { products, picked, stale } = withPicks(await this.scan(), this.settings().picks!)
    this.noteStale(stale)
    const remaining = Math.round(budget * 100) - this.view().spent
    // 强制补货不看缺口，每次固定买 1 个；起购量大于 1 的商品跳过。
    const gap = forced ? Infinity : Math.min(capacityMode ? Infinity : split || target, this.missing(r, available))
    const count = (product: Product, affordable: number) => Math.min(gap, forced ? 1 : r.limit, product.stock, affordable)
    const fits = (product: Product, quantity: number) =>
      !product.reason && product.minutes >= 30 && product.price <= Math.round(r.price * 100) && quantity >= product.min
    for (const product of products) {
      const quantity = count(product, Math.floor(remaining / product.price))
      if (!fits(product, quantity)) continue
      return {
        ...base,
        product,
        quantity,
        message:
          (picked.has(product) ? '人工选定 ' : '') +
          product.key +
          ' × ' +
          quantity +
          ' · ¥' +
          ((quantity * product.price) / 100).toFixed(2) +
          qualityNote,
      }
    }
    // 不看预算时有合格商品，说明卡在预算上。
    const overBudget = products.some((product) => fits(product, count(product, Infinity)))
    return { ...base, overBudget, message: '没有符合库存、单价和预算的商品' + qualityNote }
  }

  private staleNote = ''
  // 失效的选定条目只在变化时写一次日志，避免每轮刷屏。
  private noteStale(stale: Chosen[]) {
    const text = stale.map((k) => k.shop + '/' + k.key).join(',')
    if (text === this.staleNote) return
    this.staleNote = text
    if (stale.length) this.log.warn({ picks: stale.map((k) => ({ shop: k.shop, key: k.key, title: k.title })) }, '人工选定的商品已失效（下架或标题变化），本轮不参与下单')
  }

  private async inventory(rule: Rule) {
    const { group } = rule
    const found = (await this.client.listGroups()).find((g) => g.id === group && g.enabled)
    if (!found) throw Error('分组不可用')
    const raw = obj(await this.client.getOps('account-availability?platform=openai&group_id=' + group))
    if (
      raw.enabled !== true ||
      !raw.group ||
      typeof raw.group !== 'object' ||
      !raw.account ||
      typeof raw.account !== 'object'
    )
      throw Error('监控未启用')
    const rows = list(raw.account)
    const stats = list(raw.group).find((g) => String(g.group_id) === group)
    if (raw.timestamp != null && !(Math.abs(Date.now() - Date.parse(String(raw.timestamp))) < 120000))
      throw Error('监控快照过期')
    if ((rows.length || stats) && stats?.total_accounts !== rows.length) throw Error('分组总数不一致')
    if (new Set(rows.map((r) => String(r.account_id))).size !== rows.length) throw Error('监控账号重复')
    if (
      rows.length !== Object.keys(raw.account).length ||
      rows.some((a) => !a.account_id || typeof a.is_available !== 'boolean')
    )
      throw Error('监控数据不完整')
    // is_available 不含用量，也不含凭据失效（401）。账号 401 后进入 error，守护最多 15 分钟后才重新导入。
    // 守护仍会重试的账号，按“恢复中”计入；7 天用量达到阈值的账号已被调度器暂停，必须另行排除。
    const all = rows.length ? await this.client.listAllAccounts() : []
    const usage = new Map(all.map((a) => [a.id, a.usage]))
    const recovering = this.guard?.recoverable(all) ?? new Set<string>()
    const open = rows
      .filter((a) => a.is_available === true || recovering.has(String(a.account_id)))
      .map((a) => String(a.account_id))
    const ids = open.filter((id) => !weeklyExhausted(usage.get(id)))
    const awaiting = ids.filter((id) => recovering.has(id)).length
    const exhaustedNote =
      (open.length > ids.length ? ' · ' + (open.length - ids.length) + ' 个账号 7 天用量 ≥' + WEEKLY_PAUSE_PERCENT + '%，已排除' : '') +
      (awaiting ? ' · ' + awaiting + ' 个账号凭据失效，守护待恢复，已计入' : '')
    let perf = await this.client.getAccountPerformance(ids)
    // Sub2API 在首次返回 stale/pending 时异步刷新统计。仅重读一次，仍过期则按原规则暂停。
    if (
      rule.excludeDegraded !== false &&
      ids.some((id) => {
        const status = perf.get(id)?.statistics_status
        return status === 'pending' || status === 'stale'
      })
    ) {
      await delay(1500)
      perf = await this.client.getAccountPerformance(ids)
    }
    const usable = ids.filter((id) => {
      const p = perf.get(id)
      if (rule.excludeDegraded !== false) return healthy(p)
      if (typeof p?.paused !== 'boolean') throw Error('质量数据不完整')
      return !p.paused
    })
    const unsampled = rule.excludeDegraded === false ? [] : usable.filter((id) => noSamples(perf.get(id)))
    const sampleNote = unsampled.length ? ' · ' + unsampled.length + ' 个账号无质检样本' : ''
    const withNotes = (note: string) => note + exhaustedNote
    if (rule.targetConcurrency == null)
      return { name: found.name, available: usable.length, changes: [], qualityNote: withNotes(sampleNote ? sampleNote + '，已计入' : '') }
    const load = obj(await this.client.getOps('concurrency?platform=openai&group_id=' + group))
    const accounts = list(load.account)
    const byId = new Map(accounts.map((a) => [String(a.account_id), a]))
    if (
      load.enabled !== true ||
      !load.account ||
      typeof load.account !== 'object' ||
      byId.size !== rows.length ||
      accounts.length !== byId.size ||
      (load.timestamp != null && !(Math.abs(Date.now() - Date.parse(String(load.timestamp))) < 120000)) ||
      rows.some((row) => {
        const a = byId.get(String(row.account_id))
        return (
          !a ||
          String(a.group_id) !== group ||
          typeof a.max_capacity !== 'number' ||
          !numberIn(a.max_capacity, 0, Number.MAX_SAFE_INTEGER)
        )
      })
    )
      throw Error('并发数据不完整')
    const capacity = (members: string[]) => members.reduce((sum, id) => sum + Number(byId.get(id)?.max_capacity), 0)
    const qualityNote = withNotes(sampleNote ? sampleNote + '，计入 ' + capacity(unsampled) + ' 并发' : '')
    const base = this.perAccount()
    if (!rule.boost) return { name: found.name, available: capacity(usable), changes: [], qualityNote }
    if (!base) return { name: found.name, available: capacity(usable), changes: [], qualityNote: qualityNote + ' · 未设置导入并发，不调整账号并发' }
    // 用账号的实时并发计算，监控快照可能还没反映刚做的修改。
    const live = new Map(all.map((a) => [a.id, a.concurrency]))
    const member = (id: string): Member => ({ id, concurrency: live.get(id) ?? Number(byId.get(id)?.max_capacity) })
    const raisable = new Set(rows.filter((a) => a.is_available === true).map((a) => String(a.account_id)))
    const others = rows.map((a) => String(a.account_id)).filter((id) => !usable.includes(id))
    const plan = planConcurrency(usable.map(member), raisable, others.map(member), rule.targetConcurrency, base, rule.maxConcurrency!)
    const up = plan.changes.filter((c) => c.to > c.from).length
    return {
      name: found.name,
      ...plan,
      qualityNote: qualityNote + (up ? ' · 提高 ' + up + ' 个账号并发' : ''),
    }
  }

  private async advance(o: Purchase) {
    if (o.state === 'creating') {
      this.change(o, 'review', '创建中断，需核对店铺订单')
      return
    }
    if (o.state === 'waiting' || o.state === 'paid') {
      const cards = await this.shop.delivery(o)
      const seen = cards === null ? '未付款' : Array.isArray(cards) ? '已发货 ' + cards.length + ' 条' : cards
      if (this.lastDelivery.get(o.id) !== seen) {
        this.lastDelivery.set(o.id, seen)
        this.log.info({ order: o.id, trade: o.trade }, '取货查询：' + (seen === 'paid' ? '已付款，等待发货' : seen === 'closed' ? '订单已关闭' : seen))
      }
      if (cards === 'closed') return this.change(o, 'review', '店铺已关闭订单或退款，请核对')
      if (cards === 'paid' || (cards && this.runner.currentJobId() !== null)) {
        if (Date.now() - o.created > 1800000) return this.change(o, 'review', '付款后发货或导入等待超时，请核对')
        this.change(o, 'paid', cards === 'paid' ? '已付款，等待完整发货' : '已付款，等待导入任务空闲')
        return
      }
      if (!cards) {
        if (Date.now() - o.created > 1800000) this.change(o, 'review', '未确认支付或发货，请核对原订单')
        return
      }
      this.change(o, 'paid', '已付款，核对交付内容')
      const parsed = parseAccountLines(cards.join('\n'))
      const emails = parsed.accounts.map((a) => a.email)
      if (parsed.skipped.length || emails.length !== o.quantity || this.repo.findByEmails(emails).size)
        return this.change(o, 'review', '交付格式异常或邮箱重复，请核对')
      for (const email of emails)
        if ((await this.client.findAccountsByEmail(email)).length)
          return this.change(o, 'review', 'Sub2API 已有同邮箱账号，未覆盖')
      if (this.runner.currentJobId() !== null) return
      const { addedIds } = this.repo.addMany(
        parsed.accounts,
        { planType: /10[x倍]|x10/i.test(o.title) ? '10xteam' : '5xteam', priceCents: o.price, expiresAt: null },
        o.trade,
      )
      if (addedIds.length !== o.quantity) return this.change(o, 'review', '本地账号重复')
      o.local = addedIds
      this.change(o, 'importing', '正在导入目标分组')
      this.runner.start({ ids: addedIds, purchaseGroup: o.group })
      await this.runner.whenIdle()
    }
    if (o.state === 'importing') {
      if (this.runner.currentJobId() !== null) return
      const groups = await this.client.listAccountGroups()
      for (const id of o.local) {
        const view = this.repo.getView(id),
          account = view?.sub2apiAccountIds
        if (view?.status !== 'imported' || !account || !groups.get(account)?.some((g) => g.id === o.group)) continue
        if (o.checks.some((c) => c.account === account)) continue
        // 长期监控计划只用于后续巡检，建不出来不影响本次结果。
        await this.client
          .ensureQualityPlan(account, o.plan)
          .catch((e) => this.log.warn({ order: o.id, account, error: errText(e) }, '创建监控计划失败'))
        o.checks.push({ account })
      }
      if (!o.checks.length) return this.change(o, 'review', '导入、分组核对失败，请检查')
      o.testingAt = Date.now()
      this.change(o, 'testing', '正在检测账号')
    }
    if (o.state === 'testing') await this.verify(o)
  }

  /** 已完成订单在质保期内降智率超过阈值时提交售后。提交失败最多试 3 次。 */
  private async watchWarranty(o: Purchase, s: Settings) {
    if (!this.complainant || !s.autoComplaint || o.complaint === 'done' || (o.complaint ?? 0) >= 3) return
    if (Date.now() - o.created > o.minutes * 60000 || !o.checks.length) return
    try {
      const perf = await this.client.getAccountPerformance(o.checks.map((c) => c.account))
      const rates = o.checks.map((c) => ({ id: c.account, rate: Number(perf.get(c.account)?.degradation_percent ?? 0) }))
      const bad = rates.filter((x) => x.rate > (s.complaintThreshold ?? 0))
      if (!bad.length) return
      const views = o.local.map((id) => this.repo.getView(id))
      const accounts = bad.map(({ id }) => ({ id, label: views.find((v) => v?.sub2apiAccountIds === id)?.email ?? id }))
      const filed = await this.complainant.file(o, accounts, false)
      if (filed.status === 'none') return
      o.complaint = filed.status === 'done' ? 'done' : (o.complaint ?? 0) + 1
      // 失败时只在第一次和放弃时通知，避免每轮重复。
      if (o.complaint === 'done' || o.complaint === 1 || o.complaint >= 3) {
        const rate = Math.max(...bad.map((x) => x.rate)).toFixed(1)
        o.message = '质保期内降智率 ' + rate + '%' + filed.note
        o.notified = false
      }
      this.repo.savePurchase(o, false)
      this.log.info({ order: o.id, trade: o.trade, status: filed.status }, '质保期售后：' + filed.note)
    } catch (e) {
      this.log.warn({ order: o.id, trade: o.trade, error: errText(e) }, '质保期降智检查失败，下次重试')
    }
  }

  /** 对订单内未通过的账号做即时检测；无法判断的下一轮重试，超过 5 分钟转人工。 */
  private async verify(o: Purchase) {
    const failed: string[] = []
    await Promise.all(
      o.checks
        .filter((c) => !c.passed)
        .map(async (c) => {
          const verdict = await this.client.checkQuality(c.account).catch((e) => {
            this.log.warn({ order: o.id, account: c.account, error: errText(e) }, '账号检测请求失败')
            return 'unknown' as const
          })
          if (verdict === 'pass') c.passed = true
          if (verdict === 'fail') failed.push(c.account)
        }),
    )
    this.repo.savePurchase(o, true)
    const pending = o.checks.some((c) => !c.passed)
    if (failed.length) {
      const views = o.local.map((id) => this.repo.getView(id))
      const accounts = failed.map((id) => ({ id, label: views.find((v) => v?.sub2apiAccountIds === id)?.email ?? id }))
      const note = (this.settings().autoComplaint ? (await this.complainant?.file(o, accounts))?.note : '') ?? ''
      this.change(o, 'review', '质量检测失败，请核对降智及售后，账号 ID ' + failed.join(',') + note)
    }
    else if (!pending && o.checks.length < o.quantity)
      this.change(o, 'review', '仅 ' + o.checks.length + '/' + o.quantity + ' 个通过检测，请核对导入')
    else if (!pending) this.change(o, 'done', '导入及质量检测通过')
    else if (Date.now() - (o.testingAt ?? o.created) > 300000) this.change(o, 'review', '质检超时，请及时核对售后')
  }
}
