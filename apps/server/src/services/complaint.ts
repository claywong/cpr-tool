/**
 * 质检失败后自动提交店铺售后：复测糖果题，答错时生成截图并提交。
 *
 * @author wangzhong
 */
import { CANDY_MODEL, CANDY_PROMPT } from '../clients/quality-check'
import type { Shop } from '../clients/ldxp-shop'
import type { Sub2apiClient } from '../clients/sub2api-client'
import { beijingTime, type Evidence } from '../lib/evidence-image'
import { errText, noopLog, type Log } from '../lib/log'

export interface ComplaintOrder {
  id: string
  trade: string
  password: string
}

export class Complainant {
  constructor(
    private client: Pick<Sub2apiClient, 'candyTest'>,
    private shop: Pick<Shop, 'complain'>,
    private notice: { email: string; password: string },
    private render: (e: Evidence) => Promise<Buffer>,
    private log: Log = noopLog,
  ) {}

  /** 返回追加到订单备注的结果说明。任何失败都不抛出，交给人工处理。 */
  async file(o: ComplaintOrder, accounts: { id: string; label: string }[]): Promise<string> {
    try {
      const evidence: Evidence[] = []
      // 一张售后单最多 3 张截图。
      for (const { id, label } of accounts) {
        if (evidence.length === 3) break
        const { verdict, answer } = await this.client.candyTest(id)
        this.log.info({ order: o.id, account: id, verdict }, '售后前复测糖果题')
        if (verdict !== 'fail') continue
        const at = Date.now()
        evidence.push({ account: label, trade: o.trade, model: CANDY_MODEL, at, prompt: CANDY_PROMPT, answer: answer.trim(), expected: '21' })
      }
      if (!evidence.length) return '；糖果题复测未答错，未提交售后，请人工核对'
      const images: Buffer[] = []
      for (const e of evidence) images.push(await this.render(e))
      const first = evidence[0]
      const answered = first.answer.replace(/\s+/g, ' ').slice(0, 30)
      const content = `订单账号降智检测不通过。糖果逻辑题标准答案 21，模型 ${CANDY_MODEL} 实测回答 ${answered}，测试时间 ${beijingTime(first.at)}，详见截图。请售后处理。`
      const result = await this.shop.complain(o, { content, ...this.notice, images })
      this.log.info({ order: o.id, trade: o.trade, result }, '售后提交结果')
      if (result === 'exists') return '；订单已有售后单，未重复提交'
      if (result === 'expired') return '；已超过售后时限，未提交'
      return '；已自动提交售后'
    } catch (e) {
      this.log.warn({ order: o.id, trade: o.trade, error: errText(e) }, '自动提交售后失败')
      return '；自动售后提交失败（' + errText(e).slice(0, 60) + '），请手动提交'
    }
  }
}
