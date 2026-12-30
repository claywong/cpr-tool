/**
 * 缺号报警：分组长期低于目标、或长期无法判断是否缺号时发飞书。
 * 计时从第一次发现缺号开始，原因变化不清零；补足后清零，发过报警的再发一条恢复通知。
 * 状态存库，重启后继续计时。
 * @author wangzhong
 */
import type { Repository } from '../db/repository'
import type { Feishu } from '../clients/feishu'
import { errText, type Log } from '../lib/log'

const MINUTE = 60_000
/** 每类原因持续多久后报警。 */
export const ALERT_AFTER = {
  order: 15 * MINUTE,
  budget: 10 * MINUTE,
  config: 10 * MINUTE,
  product: 30 * MINUTE,
  query: 30 * MINUTE,
}
/** 问题没解决时的提醒间隔。 */
export const ALERT_REPEAT = 120 * MINUTE

export interface Cause {
  kind: keyof typeof ALERT_AFTER
  reason: string
  action: string
}

export interface Observation {
  /** 本轮查到的库存；查询失败时不传，表示无法判断是否缺号。 */
  stock?: { name: string; available: number; threshold: number; unit: '并发' | '账号' }
  cause?: Cause
}

interface State {
  since: number
  sentAt?: number
  name?: string
  /** 已补足、恢复通知还没发出去时记录的正文。 */
  recovered?: string
}

const KEY = 'restock-alerts'

export class ShortageAlert {
  constructor(
    private readonly repo: Repository,
    private readonly bot: Pick<Feishu, 'send' | 'ready'>,
    private readonly log: Log,
  ) {}

  private all() {
    return this.repo.getSetting<Record<string, State>>(KEY) ?? {}
  }

  private put(group: string, state?: State) {
    const all = this.all()
    if (state) all[group] = state
    else delete all[group]
    this.repo.setSetting(KEY, all)
  }

  /** 丢弃不再监控的分组（补货关闭、仅模拟、规则停用或删除），不发通知。 */
  keep(groups: string[]) {
    for (const group of Object.keys(this.all())) if (!groups.includes(group)) this.put(group)
  }

  /** 不抛错：通知失败只记日志，下一轮重发。 */
  async observe(group: string, { stock, cause }: Observation, now = Date.now()) {
    let state: State | undefined = this.all()[group]
    const name = stock?.name ?? state?.name ?? '分组 ' + group
    const level = stock && (stock.unit === '并发' ? '当前并发 ' : '可用账号 ') + stock.available + ' / 目标 ' + stock.threshold
    if (stock && stock.available >= stock.threshold) {
      if (!state) return
      if (!state.sentAt) return this.put(group)
      state.recovered ??= [name + ' 缺号已恢复', level, '持续 ' + minutes(now - state.since)].join('\n')
      this.put(group, state)
      if (await this.send(group, state.recovered, 'alert-ok-' + group + '-' + state.since)) this.put(group)
      return
    }
    if (!cause) return
    if (!state || state.recovered) state = { since: now }
    state.name = name
    this.put(group, state)
    const lasted = now - state.since
    if (lasted < ALERT_AFTER[cause.kind] || (state.sentAt && now - state.sentAt < ALERT_REPEAT)) return
    const text = [
      stock ? name + ' 缺号 ' + minutes(lasted) : name + ' 已 ' + minutes(lasted) + '无法判断是否缺号',
      level,
      '原因：' + cause.reason,
      '处理：' + cause.action,
    ]
      .filter(Boolean)
      .join('\n')
    if (await this.send(group, text, 'alert-' + group + '-' + state.since + '-' + (state.sentAt ?? 0)))
      this.put(group, { ...state, sentAt: now })
  }

  private async send(group: string, text: string, id: string) {
    if (!this.bot.ready) return false
    try {
      await this.bot.send(text, id, undefined, 'Sub2API 缺号报警')
      this.log.info({ group }, '缺号报警已发送：' + text.split('\n')[0])
      return true
    } catch (e) {
      this.log.warn({ group, error: errText(e) }, '缺号报警发送失败，下次重试')
      return false
    }
  }
}

const minutes = (ms: number) => Math.floor(ms / MINUTE) + ' 分钟'
