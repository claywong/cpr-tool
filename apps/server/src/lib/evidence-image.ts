/**
 * 把一次真实的糖果题测试结果渲染成 PNG，作为售后凭证。
 *
 * @author wangzhong
 */
import { chromium } from 'playwright'

export interface Evidence {
  account: string
  trade: string
  model: string
  /** 测试时间，毫秒时间戳。 */
  at: number
  prompt: string
  /** 模型的原始回答。 */
  answer: string
  expected: string
}

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export const beijingTime = (at: number) =>
  new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })

export function evidenceHtml(e: Evidence) {
  const row = (k: string, v: string) => `<tr><th>${k}</th><td>${escape(v)}</td></tr>`
  return `<!doctype html><meta charset="utf-8"><style>
body{margin:0;padding:24px;width:720px;font:15px/1.6 sans-serif;color:#222;background:#fff}
h1{font-size:20px;margin:0 0 12px}table{border-collapse:collapse;width:100%}
th,td{border:1px solid #ccc;padding:6px 10px;text-align:left;vertical-align:top;word-break:break-all}
th{width:110px;background:#f5f5f5;font-weight:normal}pre{white-space:pre-wrap;margin:0;font:inherit}
.bad{color:#c00;font-weight:bold}</style>
<h1>糖果逻辑题测试记录：未通过</h1><table>
${row('订单号', e.trade)}${row('账号', e.account)}${row('模型', e.model)}${row('测试时间', beijingTime(e.at) + '（北京时间）')}
<tr><th>题目</th><td><pre>${escape(e.prompt)}</pre></td></tr>
<tr><th>模型回答</th><td class="bad"><pre>${escape(e.answer.slice(0, 1500))}</pre></td></tr>
${row('标准答案', e.expected)}</table>`
}

export async function renderEvidence(e: Evidence): Promise<Buffer> {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 768, height: 400 } })
    await page.setContent(evidenceHtml(e))
    return await page.screenshot({ fullPage: true, type: 'png' })
  } finally {
    await browser.close()
  }
}
