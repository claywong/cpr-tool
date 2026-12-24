/**
 * 质检失败后自动提交店铺售后：取 sub2api 的降智检测记录，截取其详情页作为凭证提交。
 *
 * @author wangzhong
 */
import type { Shop } from '../clients/ldxp-shop'
import type { QualityRecord, Sub2apiClient } from '../clients/sub2api-client'
import { errText, noopLog, type Log } from '../lib/log'

/** 投诉内容固定，不附加其他说明。 */
export const COMPLAINT_CONTENT = '质保时间内降智'

export interface ComplaintOrder {
  id: string
  trade: string
  password: string
  /** 下单时间，只认它之后的检测记录 */
  created: number
}
export interface ComplaintAccount {
  id: string
  label: string
}
/** done：店铺侧已有结论，不必再试；none：没有降智记录；failed：出错，可重试。 */
export interface Filed {
  status: 'done' | 'none' | 'failed'
  note: string
}
export type Capture = (account: ComplaintAccount, record: QualityRecord) => Promise<Buffer>

export class Complainant {
  constructor(
    private client: Pick<Sub2apiClient, 'qualityRecords' | 'runQualityWhenPlanned'>,
    private shop: Pick<Shop, 'complain'>,
    private notice: { email: string; password: string },
    private capture: Capture,
    private log: Log = noopLog,
    private wait = { timeoutMs: 180000, pollMs: 10000 },
  ) {}

  /**
   * 提交售后，note 用于追加到订单备注。任何失败都不抛出，交给人工处理。
   * trigger 为 false 时只用已有记录，不主动触发检测。
   */
  async file(o: ComplaintOrder, accounts: ComplaintAccount[], trigger = true): Promise<Filed> {
    try {
      const images: Buffer[] = []
      // 一张售后单最多 3 张截图。
      for (const account of accounts) {
        if (images.length === 3) break
        const record = await this.degradedRecord(account.id, o.created, trigger)
        this.log.info({ order: o.id, account: account.id, found: !!record }, '查找降智检测记录')
        if (record) images.push(await this.capture(account, record))
      }
      if (!images.length) return { status: 'none', note: '；没有答案不符的检测记录，未提交售后，请人工核对' }
      const result = await this.shop.complain(o, { content: COMPLAINT_CONTENT, ...this.notice, images })
      this.log.info({ order: o.id, trade: o.trade, result }, '售后提交结果')
      const notes = { submitted: '；已自动提交售后', exists: '；订单已有售后单，未重复提交', expired: '；已超过售后时限，未提交' }
      return { status: 'done', note: notes[result] }
    } catch (e) {
      this.log.warn({ order: o.id, trade: o.trade, error: errText(e) }, '自动提交售后失败')
      return { status: 'failed', note: '；自动售后提交失败（' + errText(e).slice(0, 60) + '），请手动提交' }
    }
  }

  /** 已有降智记录直接用；没有时触发一次检测，等到出现新结果为止。 */
  private async degradedRecord(account: string, since: number, trigger: boolean) {
    const before = await this.client.qualityRecords(account, since)
    const found = before.find((r) => r.degraded)
    if (found || !trigger) return found
    const started = Date.now()
    if (!(await this.client.runQualityWhenPlanned(account, { waitMs: 0, pollMs: this.wait.pollMs }))) return undefined
    while (Date.now() - started < this.wait.timeoutMs) {
      await new Promise((r) => setTimeout(r, this.wait.pollMs))
      const records = await this.client.qualityRecords(account, since)
      if (records.length > before.length) return records.find((r) => r.degraded)
    }
    return undefined
  }
}
