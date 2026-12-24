import { describe, expect, it, vi } from 'vitest'
import { Shop } from '../src/clients/ldxp-shop'
import type { QualityRecord } from '../src/clients/sub2api-client'
import { roundLabel } from '../src/lib/quality-screenshot'
import { COMPLAINT_CONTENT, Complainant } from '../src/services/complaint'

const order = { id: 'o1', trade: 'T001', password: 'p', created: 1000 }
const accounts = [{ id: '7', label: 'a@example.org' }]
const notice = { email: 'me@example.org', password: '000000' }
const record = (degraded: boolean): QualityRecord => ({ at: 2000, degraded })

function setup(...rounds: QualityRecord[][]) {
  const qualityRecords = vi.fn(async () => rounds[rounds.length - 1])
  for (const r of rounds) qualityRecords.mockResolvedValueOnce(r)
  const client = { qualityRecords, runQualityWhenPlanned: vi.fn(async () => 1) }
  const shop = { complain: vi.fn(async () => 'submitted' as const) }
  const capture = vi.fn(async () => Buffer.from('png'))
  return { client, shop, capture, service: new Complainant(client, shop, notice, capture, undefined, { timeoutMs: 50, pollMs: 1 }) }
}

it('已有降智记录时直接截图提交，内容固定', async () => {
  const { service, shop, client, capture } = setup([record(true)])
  expect(await service.file(order, accounts)).toEqual({ status: 'done', note: '；已自动提交售后' })
  expect(client.runQualityWhenPlanned).not.toHaveBeenCalled()
  expect(capture).toHaveBeenCalledWith(accounts[0], record(true))
  expect(shop.complain).toHaveBeenCalledWith(order, { content: COMPLAINT_CONTENT, ...notice, images: [Buffer.from('png')] })
  expect(COMPLAINT_CONTENT).toBe('质保时间内降智')
})
it('没有记录时触发检测，新结果降智才提交', async () => {
  const { service, client } = setup([], [record(true)])
  expect(await service.file(order, accounts)).toEqual({ status: 'done', note: '；已自动提交售后' })
  expect(client.runQualityWhenPlanned).toHaveBeenCalledTimes(1)
})
it.each([[[record(false)]], [[]]])('没有答案不符的记录时不提交 %#', async (rows) => {
  const { service, shop } = setup(rows)
  expect((await service.file(order, accounts)).status).toBe('none')
  expect(shop.complain).not.toHaveBeenCalled()
})
it('监控场景不主动触发检测', async () => {
  const { service, client } = setup([])
  expect((await service.file(order, accounts, false)).status).toBe('none')
  expect(client.runQualityWhenPlanned).not.toHaveBeenCalled()
})
it('提交失败时转人工，不抛出', async () => {
  const { service, shop } = setup([record(true)])
  shop.complain.mockRejectedValueOnce(Error('查询密码错误'))
  expect((await service.file(order, accounts)).status).toBe('failed')
})
it('记录行时间按北京时间', () => expect(roundLabel(Date.parse('2026-12-24T09:40:10+08:00'))).toBe('09:40:10'))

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

