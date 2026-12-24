import { describe, expect, it, vi } from 'vitest'
import { Shop } from '../src/clients/ldxp-shop'
import { evidenceHtml } from '../src/lib/evidence-image'
import { Complainant } from '../src/services/complaint'

const order = { id: 'o1', trade: 'T001', password: 'p' }
const accounts = [{ id: '7', label: 'a@example.org' }]
const notice = { email: 'me@example.org', password: '000000' }

function setup(verdict: 'pass' | 'fail' | 'unknown') {
  const client = { candyTest: vi.fn(async () => ({ verdict, answer: '29' })) }
  const shop = { complain: vi.fn(async () => 'submitted' as const) }
  const render = vi.fn(async () => Buffer.from('png'))
  return { shop, render, service: new Complainant(client, shop, notice, render) }
}

it('复测答错时带截图提交', async () => {
  const { service, shop, render } = setup('fail')
  expect(await service.file(order, accounts)).toBe('；已自动提交售后')
  expect(render).toHaveBeenCalledWith(expect.objectContaining({ account: 'a@example.org', answer: '29' }))
  expect(shop.complain).toHaveBeenCalledWith(order, expect.objectContaining({ ...notice, images: [Buffer.from('png')] }))
})
it.each(['pass', 'unknown'] as const)('复测结果 %s 时不提交', async (verdict) => {
  const { service, shop } = setup(verdict)
  expect(await service.file(order, accounts)).toContain('未提交')
  expect(shop.complain).not.toHaveBeenCalled()
})
it('提交失败时转人工，不抛出', async () => {
  const { service, shop } = setup('fail')
  shop.complain.mockRejectedValueOnce(Error('查询密码错误'))
  expect(await service.file(order, accounts)).toContain('请手动提交')
})

describe('店铺售后接口', () => {
  function shop(info: Record<string, unknown>) {
    const calls: { path: string; init: any }[] = []
    const http = vi.fn(async (url: any, init: any) => {
      const path = new URL(url).pathname
      calls.push({ path, init })
      if (path.endsWith('/Order/info')) return Response.json({ code: 1, data: info })
      if (path.endsWith('/upload/file')) return Response.json({ code: 1, data: { url: 'https://wzyp.cn/u/1.png' } })
      return Response.json({ code: 1 })
    })
    return { calls, live: new Shop(http, 0) }
  }
  const complaint = { content: 'x', ...notice, images: [Buffer.from('png')] }

  it('先上传截图，再提交订单售后', async () => {
    const { calls, live } = shop({ can_complaint: true })
    expect(await live.complain(order, complaint)).toBe('submitted')
    expect(calls.map((c) => c.path)).toEqual(['/shopApi/Order/info', '/shopApi/upload/file', '/shopApi/Order/complaintOrder'])
    expect(calls[1].init.headers['Content-Type']).toMatch(/^multipart\/form-data; boundary=/)
    expect(JSON.parse(calls[2].init.body)).toMatchObject({
      trade_no: 'T001',
      reason: '描述不符',
      contact: 'me@example.org',
      query_pwd: '000000',
      images: ['https://wzyp.cn/u/1.png'],
      collect_image: '',
    })
  })
  it.each([
    [{ complaint: { status: 0 }, can_complaint: true }, 'exists'],
    [{ can_complaint: false }, 'expired'],
  ] as const)('不重复提交或超时提交 %#', async (info, result) => {
    const { calls, live } = shop(info)
    expect(await live.complain(order, complaint)).toBe(result)
    expect(calls).toHaveLength(1)
  })
})

it('截图内容转义模型回答', () => {
  const html = evidenceHtml({ account: 'a', trade: 't', model: 'm', at: 0, prompt: 'p', answer: '<b>29</b>', expected: '21' })
  expect(html).toContain('&lt;b&gt;29&lt;/b&gt;')
})
