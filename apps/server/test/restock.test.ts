import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../src/config'
import { LogBuffer } from '../src/lib/log'
import { CheckoutError, defaultShops, parseShopUrl, warrantyMinutes, Shop, blockedSummary, captchaShape } from '../src/clients/ldxp-shop'
import { Feishu } from '../src/clients/feishu'
import { Restock, carRank, kickMinutes, weeklyExhausted, withPicks, type Settings } from '../src/services/restock'
import { startFakeSub2api, type FakeSub2api } from './fake-sub2api'
import { stubAuthSite } from './fake-auth-site'
import { Sub2apiClient } from '../src/clients/sub2api-client'
import { judgeCandy } from '../src/clients/quality-check'
import { JobRunner } from '../src/services/job-runner'
import { ImportSettingsService } from '../src/services/import-settings'
import { Repository } from '../src/db/repository'
import { FieldCrypto } from '../src/db/crypto'

it.each([
  ['Team 5x 质保1小时智商与炸车', 60],
  ['10x Team 智商质保30min', 30],
  ['Team10X 质保下单后半小时不降智', 30],
  ['5xTeam 质保降智0.5H', 30],
  ['5x Team 质保购买5分钟智商', 5],
  ['Team 10x 不质保降智1小时', 0],
  ['Team 5x 质保2小时炸车 不包降智', 0],
  ['Team 5x 质保降智，1小时封号', 0],
  ['Team 5x 质保2小时炸车｜质保5分钟智商', 5],
  ['Team 15x 质保1小时降智', 0],
  ['Team 10x 质保首登 30分钟后踢', 0],
  ['Plus 5x 质保1小时降智', 0],
  ['5x team 质保下单开始半小时降至 默认口水车', 30],
  ['Team 5x 质保下单开始1小时降智', 60],
  ['Team 5x 质保1小时降至200刀', 0],
  ['Team 5x 额度降至半小时', 0],
] as const)('标题 %s', (title, n) => expect(warrantyMinutes(title)).toBe(n))

const row = {
  goods_key: 'abc',
  name: 'Team 5x 质保1小时降智',
  price: 72,
  extend: { stock_count: 4, limit_count: 1, query_password_status: 1 },
}
it('分页读全店，忽略详情描述，每次重新读取', async () => {
  const call = vi.fn(async (_: any, init: any) => {
    const p = JSON.parse(init.body).current
    return Response.json({
      code: 1,
      data: { total: 2, list: [{ ...row, goods_key: 'sku' + p, description: '不保降智', price: 80 - p }] },
    })
  })
  const shop = new Shop(call, 0, undefined, '', undefined, defaultShops.slice(0, 1))
  expect((await shop.catalog()).map((i) => i.key)).toEqual(['sku2', 'sku1'])
  await shop.catalog()
  expect(call).toHaveBeenCalledTimes(4)
})
it('飞书私聊使用本地生成的 PNG 与付款链接', async () => {
  const fetcher = vi.fn(async (url: any, opts: any) => {
    if (String(url).endsWith('/images')) {
      const file = opts.body.get('image')
      expect(file.type).toBe('image/png')
      expect(file.size).toBeGreaterThan(100)
      return Response.json({ code: 0, data: { image_key: 'img123' } })
    }
    if (String(url).includes('/messages')) {
      const msg = JSON.parse(opts.body)
      expect(msg.receive_id).toBe('ou_self')
      expect(msg.content).toContain('img123')
      expect(msg.content).toContain('https://wzyp.cn/pay')
    }
    return Response.json({ code: 0, tenant_access_token: 'test' })
  })
  await new Feishu({ appId: 'a', secret: 's', openId: 'ou_self' }, fetcher).send('订单', 'test', 'https://wzyp.cn/pay')
  expect(fetcher).toHaveBeenCalledTimes(3)
})

let fake: FakeSub2api, repo: Repository, client: Sub2apiClient, service: Restock, runner: JobRunner
const cfg: Settings = {
  enabled: true,
  dryRun: false,
  interval: 60,
  budget: 300,
  rules: [{ group: '2', enabled: true, min: 2, target: 3, limit: 1, price: 80, plan: 0 }],
}
const product = { shop: 'GGBoy', nickname: 'GGBoy', priority: 0, key: 'abc', title: row.name, price: 7200, stock: 4, min: 1, minutes: 60, reason: '' }
const order = { trade: '001', url: 'https://wzyp.cn/pay', amount: 7200 }
const shop = {
  catalog: vi.fn(async () => [product]),
  prepare: vi.fn(async () => ({ channel: 32, channelName: '支付宝', juuid: 'buyer', password: 'p' })),
  buy: vi.fn(async () => order),
  delivery: vi.fn(async (): Promise<string[] | null> => null),
  inspect: vi.fn(async (token: string) => ({ token, nickname: token + '🔥', products: 3 })),
}
const bot = { ready: true, send: vi.fn(async (..._args: unknown[]) => {}) }
beforeEach(async () => {
  vi.clearAllMocks()
  fake = await startFakeSub2api('KEY')
  repo = new Repository(':memory:', new FieldCrypto(Buffer.alloc(32, 9)))
  client = new Sub2apiClient(fake.url, 'KEY', { retries: 0 })
  runner = new JobRunner(
    repo,
    client,
    stubAuthSite(),
    { batchSize: 2, batchTimeoutMs: 5000 },
    new ImportSettingsService(repo, client),
  )
  vi.spyOn(client, 'getOps').mockResolvedValue({ enabled: true, account: {}, group: {} })
  service = new Restock(repo, client, runner, shop, bot, 'me@example.org')
  service.save(structuredClone(cfg))
})
afterEach(async () => {
  repo.close()
  await fake.close()
})
it('同组不重复下单，逐单重新选品，付款后只导入 Team，检测完成前不算成功', async () => {
  await Promise.all([service.tick(), service.tick()])
  expect(shop.buy).toHaveBeenCalledTimes(1)
  expect(service.view().orders[0].state).toBe('waiting')
  expect(JSON.stringify(service.view())).not.toContain('buyer')
  await service.tick()
  expect(shop.buy).toHaveBeenCalledTimes(1)
  shop.delivery.mockResolvedValueOnce(['multi@example.org----pw----MFA'])
  const trigger = vi.spyOn(client, 'checkQuality').mockResolvedValue('pass')
  trigger.mockResolvedValueOnce('unknown').mockResolvedValueOnce('unknown')
  await service.tick()
  await runner.whenIdle()
  await service.tick()
  expect(fake.accounts).toHaveLength(1)
  expect(fake.accounts[0].group_ids).toEqual([2])
  expect(trigger).toHaveBeenCalledTimes(2)
  expect(service.view().orders[0].state).toBe('testing')
  shop.catalog.mockResolvedValueOnce([{ ...product, key: 'new' }])
  shop.buy.mockResolvedValueOnce({ ...order, trade: '002' })
  await service.tick()
  await service.tick()
  expect(service.view().orders.some((o) => o.state === 'done')).toBe(true)
  const titles = bot.send.mock.calls.map((c) => c[3])
  expect(titles).toContain('Sub2API 自动补货')
  expect(titles).toContain('Sub2API 自动补货结果')
  // 订单号 001、标价 ¥72.00
  expect(bot.send.mock.calls[0][0]).toContain('编号 0172')
  expect(bot.send.mock.calls[0][0]).not.toContain('店铺订单号')
  expect(shop.buy).toHaveBeenCalledTimes(2)
  expect(shop.catalog).toHaveBeenCalledTimes(2)
  expect(service.view().orders[0].key).toBe('new')
})
it('模拟、预算不足和监控关闭都不下单', async () => {
  for (const extra of [{ dryRun: true }, { budget: 60 }, {}]) {
    service.save({ ...cfg, ...extra })
    if (!Object.keys(extra).length) vi.mocked(client.getOps).mockResolvedValue({ enabled: false })
    await service.tick()
  }
  expect(shop.buy).not.toHaveBeenCalled()
})
it('创建超时锁住分组，重启后也不重试', async () => {
  shop.buy.mockRejectedValueOnce(new Error('timeout'))
  await service.tick()
  await new Restock(repo, client, runner, shop, bot, 'me@example.org').tick()
  expect(shop.buy).toHaveBeenCalledTimes(1)
  expect(service.view().orders[0].state).toBe('review')
})
it('下单前关停时放弃创建', async () => {
  shop.prepare.mockImplementationOnce(async () => {
    service.save({ ...cfg, enabled: false })
    return { channel: 4, channelName: '微信', juuid: 'buyer', password: '' }
  })
  await service.tick()
  expect(shop.buy).not.toHaveBeenCalled()
})
it('无效配置不能覆盖策略', () => {
  expect(() => service.save({ ...cfg, rules: [...cfg.rules, ...cfg.rules] })).toThrow()
  expect(() => service.save({ ...cfg, budget: -10 })).toThrow()
})

it('缺少监控计划时复制指定模板，且不触发检测', async () => {
  const calls: string[] = []
  const http = vi.fn(async (url: any, init: any) => {
    calls.push(url)
    if (url.endsWith('/account-quality-plans'))
      return Response.json([{ id: 9, account_id: 3, enabled: true, pelican_config: { quality: {} } }])
    expect(JSON.parse(init.body).account_id).toBe(22)
    return Response.json({ id: 15, account_id: 22 })
  })
  await new Sub2apiClient('https://test.local', 'key', { fetchImpl: http }).ensureQualityPlan('22', 9)
  expect(calls.some((url) => url.endsWith('/run'))).toBe(false)
  expect(calls).toHaveLength(2)
})

it('即时检测：探针降智时不再测题，满血后按糖果题判定', async () => {
  let verdict = 'degraded'
  const http = vi.fn(async (url: any) => {
    if (url.endsWith('/state-probe')) return Response.json({ code: 0, data: { verdict } })
    return new Response('data: {"type":"content","text":"21"}\ndata: {"type":"test_complete","success":true}\n')
  })
  const sub = new Sub2apiClient('https://test.local', 'key', { fetchImpl: http })
  expect(await sub.checkQuality('22')).toBe('fail')
  expect(http).toHaveBeenCalledTimes(1)
  verdict = 'inconclusive'
  expect(await sub.checkQuality('22')).toBe('unknown')
  verdict = 'healthy'
  expect(await sub.checkQuality('22')).toBe('pass')
})

it('管理 API 默认禁用，验证参数并保存模拟策略', async () => {
  const { buildApp } = await import('../src/app')
  const { app } = await buildApp({
    config: {
      sub2apiUrl: fake.url,
      sub2apiAdminKey: 'KEY',
      toolSecret: Buffer.alloc(32, 1),
      toolToken: 'access',
      host: '127.0.0.1',
      port: 0,
      authSiteUrl: '',
      sessionSiteUrl: '',
      batchSize: 2,
      batchTimeoutMs: 2000,
      headless: true,
      dbPath: ':memory:',
      publicDir: '/missing',
    },
    authSite: stubAuthSite(),
  })
  try {
    const url = '/api/restock',
      headers = { authorization: 'Bearer access' }
    expect((await app.inject({ url })).statusCode).toBe(401)
    expect((await app.inject({ url, headers })).json().data.settings).toMatchObject({ enabled: false, dryRun: true })
    expect((await app.inject({ url, headers, method: 'PUT', payload: { ...cfg, budget: 0 } })).statusCode).toBe(400)
    expect(
      (await app.inject({ url, headers, method: 'PUT', payload: { ...cfg, dryRun: true } })).json().data.settings.enabled,
    ).toBe(true)
  } finally {
    await app.close()
  }
})

it('反向代理占用 Authorization 做 Basic Auth 时，X-Tool-Token 头仍可通过令牌校验', async () => {
  const { buildApp } = await import('../src/app')
  const { app } = await buildApp({
    config: {
      sub2apiUrl: fake.url, sub2apiAdminKey: 'KEY', toolSecret: Buffer.alloc(32, 1), toolToken: 'access',
      host: '127.0.0.1', port: 0, authSiteUrl: '', sessionSiteUrl: '', batchSize: 2, batchTimeoutMs: 2000,
      headless: true, dbPath: ':memory:', publicDir: '/missing',
    },
    authSite: stubAuthSite(),
  })
  try {
    const url = '/api/restock'
    const basic = 'Basic ' + Buffer.from('user:pass').toString('base64')
    expect((await app.inject({ url, headers: { authorization: basic } })).statusCode).toBe(401)
    expect((await app.inject({ url, headers: { authorization: basic, 'x-tool-token': 'wrong' } })).statusCode).toBe(401)
    expect((await app.inject({ url, headers: { authorization: basic, 'x-tool-token': 'access' } })).statusCode).toBe(200)
    expect((await app.inject({ url, headers: { 'x-tool-token': 'access' } })).statusCode).toBe(200)
    expect((await app.inject({ url: url + '?token=access', headers: { authorization: basic } })).statusCode).toBe(200)
  } finally {
    await app.close()
  }
})

it('真实协议桩：重查库存，按渠道名回退微信，匹配发货并拒绝异常金额', async () => {
  let stock = 4
  let requiresPassword = 1
  const call = vi.fn(async (url: any, init: any) => {
    const data = JSON.parse(init.body || '{}')
    const reply = (v: object) => Response.json({ code: 1, data: v })
    if (url.endsWith('/goodsList'))
      return reply({ list: [{ ...row, extend: { ...row.extend, stock_count: stock } }], total: 1 })
    if (url.endsWith('/goodsInfo'))
      return reply({
        ...row,
        status: 1,
        extend: { limit_count: 1, query_password_status: requiresPassword },
        user: { nickname: 'GGBoy' },
      })
    if (url.endsWith('/getUserChannel'))
      return reply([
        { id: 4, name: '微信' },
        { id: 32, name: '支付宝', status: 0 },
      ])
    if (url.includes('buyerBlackJs')) return new Response("iframe.src='/shopApi/common/buyerBlackIframe'")
    if (url.includes('buyerBlackIframe')) return new Response("const juuid='buyer'")
    if (url.endsWith('/Pay/order')) {
      expect(data.channel_id).toBe(4)
      expect(data.query_password).toBe('exampleSecret')
      expect(data.contact).toBe('owner@example.org')
      expect(init.headers.Visitorid).toBeTruthy()
      return reply({ trade_no: 't', payurl: 'https://wzyp.cn/pay', total_amount: '72.00' })
    }
    if (url.endsWith('/Order/info')) {
      expect(data.query_password).toBe('exampleSecret')
      return reply({
        trade_no: data.trade_no,
        status: 1,
        goods: { goods_key: 'abc' },
        total_amount: 72,
        quantity: 1,
        response: { cards: ['data'] },
      })
    }
    throw Error('unexpected path')
  })
  const config = loadConfig({
    sub2api_url: 'test',
    sub2api_adminkey: 'key',
    TOOL_SECRET: Buffer.alloc(32).toString('base64'),
    RESTOCK_CONTACT: 'owner@example.org',
    RESTOCK_QUERY_PASSWORD: 'exampleSecret',
  })
  const live = new Shop(call, 0, config.restock?.queryPassword, '', undefined, defaultShops.slice(0, 1))
  const [p] = await live.catalog()
  const checkout = await live.prepare(p)
  expect(checkout.password).toBe('exampleSecret')
  await expect(live.prepare(p, 1, 'ab')).rejects.toThrow('联系方式')
  const created = await live.buy(p, 1, config.restock!.contact!, checkout)
  const purchase = { ...created, password: checkout.password, key: p.key, quantity: 1 }
  expect(await live.delivery(purchase)).toEqual(['data'])
  await expect(live.delivery({ ...purchase, amount: 7300 })).rejects.toThrow()
  requiresPassword = 0
  expect((await live.prepare(p)).password).toBe('')
  stock = 2
  await expect(live.prepare(p, 2)).resolves.toMatchObject({ channel: 4 })
  await expect(live.prepare(p, 3)).rejects.toThrow()
  stock = 0
  await expect(live.prepare(p)).rejects.toThrow()
})

it('过期数据不得触发采购，按分组核对总数，执行质量阈值和暂停规则', async () => {
  const accounts = [1, 2, 3, 4].map((id) => ({ account_id: id, is_available: id !== 4 }))
  vi.mocked(client.getOps).mockResolvedValue({
    enabled: true,
    account: accounts,
    group: { 2: { group_id: 2, total_accounts: 4 } },
  })
  fake.performance[1] = {
    statistics_status: 'stale',
    quality_samples: 2,
    degradation_percent: 30,
    config: { enabled: true, degradation: { max: 40 } },
  }
  fake.performance[2] = { quality_samples: 2, degradation_percent: 50, config: { enabled: true, degradation: { max: 40 } } }
  fake.performance[3] = { quality_samples: 2, degradation_percent: 0, paused: true }
  await service.tick()
  expect(shop.buy).not.toHaveBeenCalled()
  fake.performance[1].statistics_status = 'ready'
  vi.mocked(client.getOps).mockResolvedValueOnce({
    enabled: true,
    account: accounts,
    group: { 2: { group_id: 2, total_accounts: 5 } },
  })
  await service.tick()
  expect(shop.buy).not.toHaveBeenCalled()
  await service.tick()
  expect(service.view().decisions['2'].available).toBe(1)
  expect(shop.buy).toHaveBeenCalledTimes(1)
})
it('不同分组各查一次，通知失败重试不重下，金额不一致禁止发送链接', async () => {
  service.save({ ...cfg, rules: [...cfg.rules, { ...cfg.rules[0], group: '7' }] })
  shop.buy.mockResolvedValueOnce({ ...order, amount: 8500 })
  bot.send.mockRejectedValueOnce(Error('offline'))
  await service.tick()
  expect(shop.catalog).toHaveBeenCalledTimes(2)
  expect(service.view().orders.find((o) => o.group === '2')).toMatchObject({ url: '', state: 'review', notified: false })
  await service.tick()
  expect(bot.send).toHaveBeenCalledTimes(3)
  expect(shop.buy).toHaveBeenCalledTimes(2)
})

it('拆单后达到最低值但未到目标，继续重新选品，达标后停止', async () => {
  service.save({ ...cfg, rules: [{ ...cfg.rules[0], min: 1, target: 2 }] })
  shop.delivery.mockResolvedValueOnce(['bizonly@example.org----pw----MFA'])
  vi.spyOn(client, 'checkQuality').mockResolvedValue('pass')
  await service.tick()
  await service.tick()
  await service.tick()
  const snapshot = (n: number) => ({
    enabled: true,
    account: Array.from({ length: n }, (_, i) => ({ account_id: i + 1, is_available: true })),
    group: { 2: { group_id: 2, total_accounts: n } },
  })
  fake.performance[1] = fake.performance[2] = { quality_samples: 1, degradation_percent: 0 }
  vi.mocked(client.getOps).mockResolvedValue(snapshot(1))
  shop.buy.mockResolvedValueOnce({ ...order, trade: '002' })
  await service.tick()
  expect(shop.catalog).toHaveBeenCalledTimes(2)
  expect(shop.buy).toHaveBeenCalledTimes(2)
  service.close(service.view().orders[0].id)
  vi.mocked(client.getOps).mockResolvedValue(snapshot(2))
  await service.tick()
  expect(shop.buy).toHaveBeenCalledTimes(2)
})
it('检测失败告警、锁住分组并隐藏密钥', async () => {
  shop.delivery.mockResolvedValueOnce(['bizonly@example.org----UNIQUE_PW----UNIQUE_MFA'])
  vi.spyOn(client, 'checkQuality').mockResolvedValue('fail')
  for (let i = 0; i < 4; i++) await service.tick()
  expect(service.view().orders[0].state).toBe('review')
  expect(shop.buy).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(bot.send.mock.calls)).toContain('检测失败')
  expect(JSON.stringify([bot.send.mock.calls, service.view()])).not.toContain('UNIQUE_')
})

it('账号持续无法判断超过 5 分钟时转人工核对', async () => {
  shop.delivery.mockResolvedValueOnce(['bizonly@example.org----pw----MFA'])
  vi.spyOn(client, 'checkQuality').mockRejectedValue(Error('HTTP 502'))
  for (let i = 0; i < 3; i++) await service.tick()
  const stored = repo.purchases<any>(true)[0]
  expect(stored.state).toBe('testing')
  repo.savePurchase({ ...stored, testingAt: Date.now() - 301000 }, true)
  await service.tick()
  expect(service.view().orders[0]).toMatchObject({ state: 'review', message: expect.stringContaining('质检超时') })
})

it('题目回答按 21 判定，流未成功结束时无法判断', () => {
  const sse = (text: string, success = true) =>
    `data: {"type":"content","text":"${text}"}\n\ndata: {"type":"test_complete","success":${success}}\n`
  expect(judgeCandy(sse('21'))).toBe('pass')
  expect(judgeCandy(sse('29'))).toBe('fail')
  expect(judgeCandy(sse('21', false))).toBe('unknown')
  expect(judgeCandy('')).toBe('unknown')
})

it('新账号质量计划列表不返回模板内容或账号机密', async () => {
  const sub = new Sub2apiClient('https://test.local', 'KEY', {
    fetchImpl: async () =>
      Response.json([
        { id: 12, enabled: true, account_id: 3, pelican_config: { quality: { judge: 'secret' }, rule_name: '日常质检' } },
        { id: 13, enabled: false, account_id: 4, pelican_config: { quality: {} } },
      ]),
  })
  expect(await sub.qualitySources()).toEqual([{ id: 12, name: '日常质检', account: 3 }])
})
it('缺失监控分组数据时不可把空响应当作零库存', async () => {
  vi.mocked(client.getOps).mockResolvedValue({ enabled: true, account: {} })
  await service.tick()
  expect(shop.buy).not.toHaveBeenCalled()
})

it('部分导入失败时，仍然触发同批成功账号的质量检测', async () => {
  service.save({ ...cfg, rules: [{ ...cfg.rules[0], limit: 2 }] })
  shop.buy.mockResolvedValueOnce({ ...order, amount: 14400 })
  shop.delivery.mockResolvedValueOnce(['fail@example.org----pw----MFA', 'bizonly@example.org----pw----MFA'])
  const trigger = vi.spyOn(client, 'checkQuality').mockResolvedValue('pass')
  await service.tick()
  await service.tick()
  await service.tick()
  expect(trigger).toHaveBeenCalledTimes(1)
  expect(service.view().orders[0].state).toBe('review')
})
it('店铺关闭订单后不再保留付款链接', async () => {
  const live = new Shop(async () => Response.json({ code: 1, data: { trade_no: 'trade', status: 2 } }))
  expect(await live.delivery({ trade: 'trade', password: 'p', key: 'abc', quantity: 1, amount: 600 })).toBe('closed')
})

describe('取货会话', () => {
  const md5 = (s: string) => createHash('md5').update(s).digest('hex')
  const reply = (data: unknown, cookie = '') =>
    new Response(JSON.stringify({ code: 1, msg: 'success', data }), cookie ? { headers: { 'Set-Cookie': cookie } } : {})
  const order = { trade: 't1', password: 'pw', key: 'abc', quantity: 1, amount: 7200 }
  function shop(solver: (img: Buffer) => Promise<string>, blocked = false, store?: any, log?: any) {
    const seen: string[] = []
    const http = vi.fn(async (url: any, init: any) => {
      const data = init.body ? JSON.parse(init.body) : {}
      seen.push(String(url).replace('https://wzyp.cn/shopApi/', ''))
      if (blocked) return new Response('<html>403</html>', { status: 403 })
      if (url.toLowerCase().includes('captchastart') && !url.includes('captchaImg'))
        return reply(
          {
            img_url: 'https://wzyp.cn/shopApi/common/captchaImg.html?key=a',
            check_url: 'https://wzyp.cn/shopApi/common/captchaCheck.html?key=b',
            ip: '1.2.3.4',
          },
          'sid=s1; path=/',
        )
      if (url.includes('captchaImg')) return new Response(Buffer.from('img'))
      if (url.toLowerCase().includes('captchacheck') && !url.includes('captchaImg'))
        return data.code === 'ab12' && data.sign === md5(md5('ab121.2.3.4') + 'JING')
          ? reply({ ticket: 'tk' })
          : Response.json({ code: 0, msg: '验证码错误' })
      if (url.endsWith('/Order/list')) {
        expect(data).toMatchObject({ keywords: 'owner@example.org', ticket: 'tk' })
        return reply({ list: [] })
      }
      if (url.endsWith('/Order/info')) {
        expect(init.headers.Referer).toBe('https://wzyp.cn/order')
        if (!String(init.headers.Cookie).includes('sid=s1'))
          return Response.json({ code: 0, msg: '为保护您的卡密安全，请在「订单查询」中输入联系方式' })
        return reply({
          trade_no: 't1',
          status: 1,
          goods: { goods_key: 'abc' },
          total_amount: 72,
          quantity: 1,
          response: { cards: ['a----b----c'] },
        })
      }
      throw Error('unexpected path')
    })
    return { live: new Shop(http as any, 0, 'pw', 'owner@example.org', solver, undefined, log, store), seen }
  }

  it('先过验证码并按联系方式查询，再带会话取卡密，验证码错误时重试', async () => {
    const solver = vi.fn().mockResolvedValueOnce('zzzz').mockResolvedValue('ab12')
    const { live, seen } = shop(solver)
    expect(await live.delivery(order)).toEqual(['a----b----c'])
    expect(solver).toHaveBeenCalledTimes(2)
    expect(seen.filter((s) => s === 'Order/list').length).toBe(1)
    // 会话仍有效时不再识别验证码
    await live.delivery(order)
    expect(solver).toHaveBeenCalledTimes(2)
  })

  it('会话建立后一直复用，不按时间提前续期', async () => {
    vi.useFakeTimers()
    try {
      const solver = vi.fn().mockResolvedValue('ab12')
      const { live } = shop(solver)
      await live.delivery(order)
      vi.setSystemTime(Date.now() + 3 * 3600000)
      await live.delivery(order)
      expect(solver).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('会话保存后，重启也不再请求验证码；会话失效时才重建', async () => {
    let saved: any = null
    const store = { load: () => saved, save: (s: any) => (saved = JSON.parse(JSON.stringify(s))) }
    await shop(vi.fn().mockResolvedValue('ab12'), false, store).live.delivery(order)
    expect(saved.cookies).toEqual([['sid', 's1']])
    const again = vi.fn().mockResolvedValue('ab12')
    const { live, seen } = shop(again, false, store)
    expect(await live.delivery(order)).toEqual(['a----b----c'])
    expect(again).not.toHaveBeenCalled()
    expect(seen).toEqual(['Order/info'])
    // 保存的 cookie 已失效：店铺要求会话验证，重建一次
    saved = { ...saved, cookies: [['sid', 'old']] }
    const stale = vi.fn().mockResolvedValue('ab12')
    expect(await shop(stale, false, store).live.delivery(order)).toEqual(['a----b----c'])
    expect(stale).toHaveBeenCalledTimes(1)
  })

  it('403 冷却保存后，重启仍不请求验证码', async () => {
    let saved: any = null
    const store = { load: () => saved, save: (s: any) => (saved = JSON.parse(JSON.stringify(s))) }
    await expect(shop(vi.fn(), true, store).live.delivery(order)).rejects.toThrow('人工验证')
    const { live, seen } = shop(vi.fn(), false, store)
    await expect(live.delivery(order)).rejects.toThrow('冷却')
    expect(seen).toEqual([])
  })

  it('403 时记录限流诊断：路径、请求量、验证码次数和限流响应头', async () => {
    const warn = vi.fn()
    const { live } = shop(vi.fn(), true, undefined, { info() {}, warn })
    await expect(live.delivery(order)).rejects.toThrow('人工验证')
    const call = warn.mock.calls.find((c) => c[1].includes('限流诊断'))
    expect(call?.[0]).toMatchObject({ path: '/shopApi/common/captchastart', requests10m: 1, captchaStarts10m: 1, sessionAgeSeconds: null })
  })

  it('403 正文摘要去掉脚本、链接、IP 和令牌；凭证只输出格式', () => {
    const text = blockedSummary('<title>Blocked</title><script>var k="secret"</script><p>IP 1.2.3.4 a@b.com https://x.cn/a?t=1 id 1234567 denied</p>')
    expect(text).toBe('Blocked IP * * * id * denied')
    const param = Buffer.from(JSON.stringify({ sceneId: 'x', data: 'secret' })).toString('base64')
    expect(captchaShape(param)).toEqual({ length: param.length, format: 'base64-json', keys: ['sceneId', 'data'] })
    expect(captchaShape(undefined)).toBeNull()
  })

  it('识别连续失败后冷却，不再请求验证码', async () => {
    const solver = vi.fn().mockResolvedValue('no')
    const { live, seen } = shop(solver)
    await expect(live.delivery(order)).rejects.toThrow('验证码识别失败')
    const calls = seen.length
    await expect(live.delivery(order)).rejects.toThrow('冷却')
    expect(seen.length).toBe(calls)
  })

  it('店铺返回 403 时抛出人工验证错误，并暂停再次请求验证码', async () => {
    const { live, seen } = shop(vi.fn(), true)
    await expect(live.delivery(order)).rejects.toThrow('人工验证')
    expect(seen).toEqual(['common/captchastart'])
    await expect(live.delivery(order)).rejects.toThrow('冷却')
    expect(seen).toHaveLength(1)
  })
})

describe('多店铺优先级', () => {
  const rows = (token: string, price: number) => ({
    total: 1,
    list: [{ ...row, goods_key: token + '1', price, extend: { ...row.extend, stock_count: 5 } }],
  })
  const reply = (v: object) => Response.json({ code: 1, data: v })
  const market = (fail: string[] = []) =>
    new Shop(
      vi.fn(async (_: any, init: any) => {
        const { token } = JSON.parse(init.body)
        if (fail.includes(token)) return new Response('x', { status: 500 })
        return reply(rows(token, token === 'GGBoy' ? 80 : 50))
      }) as any,
      0,
    )

  it('先 GGBoy，后 TomAI，每个商品带店铺和优先级', async () => {
    const all = await market().catalog()
    expect(all.map((p) => [p.shop, p.priority, p.key])).toEqual([
      ['GGBoy', 0, 'GGBoy1'],
      ['TomAI', 1, 'TomAI1'],
    ])
  })

  it('备选店铺失败时跳过，首选店铺失败时暂停', async () => {
    expect((await market(['TomAI']).catalog()).map((p) => p.shop)).toEqual(['GGBoy'])
    await expect(market(['GGBoy']).catalog()).rejects.toThrow()
  })

  it('TomAI 商品使用 TomAI 的昵称校验和店铺页', async () => {
    const seen: string[] = []
    const live = new Shop(
      vi.fn(async (url: any, init: any) => {
        const data = JSON.parse(init.body || '{}')
        seen.push(url + ' ' + init.headers.Referer)
        if (url.endsWith('/goodsList')) return reply(rows('TomAI', 50))
        if (url.endsWith('/goodsInfo'))
          return reply({ ...row, goods_key: 'TomAI1', price: 50, status: 1, extend: { limit_count: 1, query_password_status: 0 }, user: { nickname: 'TomAI🔥' } })
        if (url.endsWith('/getUserChannel')) return reply([{ id: 1, name: '支付宝' }])
        if (url.includes('buyerBlackJs')) return new Response("iframe.src='/shopApi/common/buyerBlackIframe'")
        if (url.includes('buyerBlackIframe')) return new Response("const juuid='buyer'")
        throw Error('unexpected ' + url + JSON.stringify(data))
      }) as any,
      0,
    )
    const tom = (await live.catalog()).find((p) => p.shop === 'TomAI')!
    await expect(live.prepare(tom)).resolves.toMatchObject({ channel: 1 })
    expect(seen.some((s) => s.endsWith('https://wzyp.cn/shop/TomAI'))).toBe(true)
  })

  it('GGBoy 有合格商品时不买更便宜的 TomAI，GGBoy 无合格商品时回退 TomAI', async () => {
    const tom = { ...product, shop: 'TomAI', priority: 1, key: 'tom', price: 5000 }
    shop.catalog.mockResolvedValueOnce([product, tom])
    await service.tick()
    expect(shop.buy).toHaveBeenCalledWith(expect.objectContaining({ shop: 'GGBoy' }), 1, 'me@example.org', expect.anything())
    expect(service.view().orders[0].shop).toBe('GGBoy')
    repo.setSetting('restock-splits', {})
    for (const o of repo.purchases<any>(true)) repo.savePurchase({ ...o, state: 'done' }, false)
    shop.catalog.mockResolvedValueOnce([{ ...product, reason: '库存未知或不足' }, tom])
    shop.buy.mockResolvedValueOnce({ ...order, trade: '002' })
    await service.tick()
    expect(shop.buy).toHaveBeenLastCalledWith(expect.objectContaining({ shop: 'TomAI' }), 1, 'me@example.org', expect.anything())
  })

  it('同一店铺内按 头车、二车、三车、未标车次 排序，再比价格', async () => {
    const car = (key: string, title: string, price: number) => ({ ...product, key, title: title + ' ' + row.name, price })
    expect(carRank('头车 Team')).toBe(0)
    expect(carRank('二车 Team')).toBe(1)
    expect(carRank('三车 Team')).toBe(2)
    expect(carRank('Team')).toBe(3)
    expect([kickMinutes('首登 30分钟后踢'), kickMinutes('2小时后踢'), kickMinutes('1天后踢'), kickMinutes('半小时后踢')]).toEqual([30, 120, 1440, 30])
    expect([kickMinutes('不踢'), kickMinutes('长效号')]).toEqual([Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER])
    expect([kickMinutes('会踢'), kickMinutes('Team')]).toEqual([0, -1])
    shop.catalog.mockResolvedValueOnce([car('plain', '', 5000), car('third', '三车', 5500), car('second', '二车', 6000), car('first', '头车', 7000)])
    expect((await service.scan()).map((p) => p.key)).toEqual(['first', 'second', 'third', 'plain'])
    shop.catalog.mockResolvedValueOnce([car('b', '头车', 7000), car('a', '头车', 6500), { ...car('tom', '头车', 1000), shop: 'TomAI', priority: 1 }])
    expect((await service.scan()).map((p) => p.key)).toEqual(['a', 'b', 'tom'])
    shop.catalog.mockResolvedValueOnce([
      { ...product, key: 'cheap', price: 5000, minutes: 60 },
      { ...product, key: 'long', price: 7000, minutes: 120 },
    ])
    expect((await service.scan()).map((p) => p.key)).toEqual(['long', 'cheap'])
    const kick = (key: string, title: string, price: number) => ({ ...product, key, title, price })
    shop.catalog.mockResolvedValueOnce([
      kick('none', 'Team 5x 质保1小时降智', 5000),
      kick('k30', 'Team 5x 质保1小时降智 首登30分钟后踢', 5000),
      kick('k2h', 'Team 5x 质保1小时降智 首登2小时后踢', 6000),
      kick('keep', 'Team 5x 质保1小时降智 长效', 9000),
    ])
    expect((await service.scan()).map((p) => p.key)).toEqual(['keep', 'k2h', 'k30', 'none'])
  })
})

it('店铺 403 时，新订单保持等待付款并自动重试，不立刻转人工核对', async () => {
  await service.tick()
  expect(service.view().orders[0].state).toBe('waiting')
  shop.delivery.mockRejectedValueOnce(new CheckoutError('店铺要求人工验证（HTTP 403）'))
  await service.tick()
  expect(service.view().orders[0]).toMatchObject({ state: 'waiting', message: '店铺暂时拒绝查询，稍后自动重试' })
  const old = repo.purchases<any>(true)[0]
  repo.savePurchase({ ...old, created: Date.now() - 1000000 }, false)
  shop.delivery.mockRejectedValueOnce(new CheckoutError('店铺要求人工验证（HTTP 403）'))
  await service.tick()
  expect(service.view().orders[0].state).toBe('review')
})

it('因店铺 403 转人工核对的订单可以恢复自动取货，其他人工核对订单不可恢复', async () => {
  await service.tick()
  const id = service.view().orders[0].id
  const stored = () => repo.purchases<any>(true)[0]
  repo.savePurchase({ ...stored(), state: 'review', message: '店铺要求人工验证，请到订单查询页核对并取货', created: 1 }, true)
  service.resume(id)
  expect(service.view().orders[0]).toMatchObject({ state: 'waiting', notified: true })
  expect(stored().created).toBeGreaterThan(1)
  repo.savePurchase({ ...stored(), state: 'review', message: '订单金额与预期不符，暂停付款' }, true)
  expect(() => service.resume(id)).toThrow('不允许恢复')
})

it('交付格式异常转人工核对、尚未导入的订单可以恢复取货', async () => {
  await service.tick()
  const id = service.view().orders[0].id
  const stored = () => repo.purchases<any>(true)[0]
  repo.savePurchase({ ...stored(), state: 'review', message: '交付格式异常或邮箱重复，请核对', created: 1 }, true)
  service.resume(id)
  expect(service.view().orders[0]).toMatchObject({ state: 'waiting', notified: true })
  expect(stored().created).toBeGreaterThan(1)
})

it('自动核查只适用于可重试的人工核对原因，视图带 canRecheck', async () => {
  await service.tick()
  const id = service.view().orders[0].id
  const stored = () => repo.purchases<any>(true)[0]
  const can = () => service.view().orders[0].canRecheck
  for (const message of ['未确认支付或发货，请核对原订单', '付款后发货或导入等待超时，请核对', 'Sub2API 已有同邮箱账号，未覆盖']) {
    repo.savePurchase({ ...stored(), state: 'review', message, local: [] }, true)
    expect(can()).toBe(true)
  }
  for (const message of ['店铺已关闭订单或退款，请核对', '订单金额与预期不符，暂停付款']) {
    repo.savePurchase({ ...stored(), state: 'review', message, local: [] }, true)
    expect(can()).toBe(false)
    expect(() => service.resume(id)).toThrow('不允许恢复')
  }
  repo.savePurchase({ ...stored(), state: 'review', message: '未确认支付或发货，请核对原订单', local: [7] }, true)
  expect(can()).toBe(false)
})

it('采购导入的账号带订单号，旧账号可以补订单号且不覆盖已有值', async () => {
  const ids = repo.addMany([{ email: 'a@example.com', password: 'p', mfaSecret: 's' }], undefined, 'LD1').addedIds
  const old = repo.addMany([{ email: 'b@example.com', password: 'p', mfaSecret: 's' }]).addedIds
  expect(repo.getView(ids[0])?.orderNo).toBe('LD1')
  expect(repo.getView(old[0])?.orderNo).toBeNull()
  expect(repo.backfillOrderNo([...ids, ...old], 'LD2')).toBe(1)
  expect(repo.getView(ids[0])?.orderNo).toBe('LD1')
  expect(repo.getView(old[0])?.orderNo).toBe('LD2')
})

it('账号已取回但导入核对失败的订单可以恢复核对，不重复通知', async () => {
  await service.tick()
  const id = service.view().orders[0].id
  const stored = () => repo.purchases<any>(true)[0]
  repo.savePurchase({ ...stored(), state: 'review', message: '导入、分组核对或触发质量计划失败，请检查', local: [] }, true)
  expect(() => service.resume(id)).toThrow('不允许恢复')
  repo.savePurchase({ ...stored(), local: [7] }, true)
  service.resume(id)
  expect(service.view().orders[0]).toMatchObject({ state: 'importing', notified: true })
})

it('恢复导入核对时，未导入成功的账号按采购分组重新启动导入任务', async () => {
  await service.tick()
  const o0 = repo.purchases<any>(true)[0]
  const [accountId] = repo.addMany([{ email: 'x@example.com', password: 'p', mfaSecret: 's' }]).addedIds
  repo.setStatus(accountId, 'import_failed', '采购账号没有唯一的 Team 工作空间')
  repo.savePurchase({ ...o0, state: 'review', message: '导入、分组核对或触发质量计划失败，请检查', local: [accountId] }, true)
  const start = vi.spyOn(runner, 'start').mockReturnValue(1)
  service.resume(o0.id)
  expect(start).toHaveBeenCalledWith({ ids: [accountId], purchaseGroup: o0.group })
})

describe('人工选定商品', () => {
  const chosen = { ...product, key: 'pick', title: '人工选定的商品', price: 7900 }
  const pick = { shop: 'GGBoy', key: 'pick', title: chosen.title }
  const withPick = (picks: object[]) => service.save({ ...structuredClone(cfg), picks } as Settings)

  it('选定商品先于自动选品，即使它更贵', async () => {
    withPick([pick])
    shop.catalog.mockResolvedValueOnce([product, chosen])
    await service.tick()
    expect(shop.buy).toHaveBeenCalledWith(expect.objectContaining({ key: 'pick' }), 1, 'me@example.org', expect.anything())
  })

  it('标题变化后选定失效，按原规则选品', async () => {
    withPick([pick])
    shop.catalog.mockResolvedValueOnce([product, { ...chosen, title: '改过的标题' }])
    await service.tick()
    expect(shop.buy).toHaveBeenCalledWith(expect.objectContaining({ key: 'abc' }), 1, 'me@example.org', expect.anything())
  })

  it('选定商品下架、超过价格上限或缺货时，跳过并按原规则选品', async () => {
    withPick([pick])
    for (const rows of [[product], [product, { ...chosen, price: 9000 }], [product, { ...chosen, reason: '库存未知或不足' }]]) {
      repo.setSetting('restock-splits', {})
      for (const o of repo.purchases<any>(true)) repo.savePurchase({ ...o, state: 'done' }, false)
      shop.catalog.mockResolvedValueOnce(rows)
      shop.buy.mockResolvedValueOnce({ ...order, trade: String(Math.random()) })
      await service.tick()
      expect(shop.buy).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'abc' }), 1, 'me@example.org', expect.anything())
    }
  })

  it('多个选定商品按清单顺序检查', () => {
    const other = { ...chosen, key: 'other', title: '另一个' }
    const out = withPicks([product, chosen, other], [{ shop: 'GGBoy', key: 'other', title: '另一个' }, pick, { shop: 'GGBoy', key: 'gone', title: 'x' }])
    expect(out.products.map((p) => p.key)).toEqual(['other', 'pick', 'abc'])
    expect(out.stale.map((k) => k.key)).toEqual(['gone'])
  })

  it('保存时拒绝重复、缺少标题和过多的选定', () => {
    expect(() => withPick([pick, pick])).toThrow('人工选定清单无效')
    expect(() => withPick([{ ...pick, title: ' ' }])).toThrow('人工选定清单无效')
    expect(() => withPick([{ ...pick, key: 'a' }])).toThrow('人工选定清单无效')
    expect(() => withPick(Array.from({ length: 51 }, (_, i) => ({ ...pick, key: 'k' + String(i).padStart(3, '0') })))).toThrow('人工选定清单无效')
    expect(() => withPick([])).not.toThrow()
  })

  it('旧设置没有选定清单时，视图返回空清单', () => {
    expect(service.view().settings.picks).toEqual([])
  })
})

it('使用已核对的企业邮箱发送私聊，不复用其他应用的 open_id', async () => {
  const http = vi.fn(async (url: any, init: any) => {
    if (url.includes('/messages')) {
      expect(url).toContain('receive_id_type=email')
      expect(JSON.parse(init.body).receive_id).toBe('owner@example.org')
    }
    return Response.json({ code: 0, tenant_access_token: 'test' })
  })
  await new Feishu({ appId: 'app', secret: 'test', email: 'owner@example.org' }, http).send('模拟', 'event')
  expect(http).toHaveBeenCalledTimes(2)
})

function capacityRule(targetConcurrency: number, excludeDegraded: boolean) {
  repo.setSetting('import', { concurrencyLimit: 50 })
  const rule = { ...cfg.rules[0], limit: 4, targetConcurrency, excludeDegraded }
  service.save({ ...cfg, rules: [rule] })
  const account = [1, 2, 3, 4].map((account_id) => ({ account_id, is_available: account_id !== 3 }))
  const group = { 2: { group_id: 2, total_accounts: 4 } }
  const capacity = account.map(({ account_id }) => ({
    account_id,
    group_id: 2,
    max_capacity: account_id === 1 ? 70 : 50,
    current_in_use: 40,
  }))
  vi.mocked(client.getOps).mockImplementation(async (path) => {
    if (!path.endsWith('group_id=2')) throw Error('分组过滤缺失')
    return { enabled: true, account: path.startsWith('concurrency?') ? capacity : account, group }
  })
  fake.performance[1] = { quality_samples: 3, degradation_percent: 0 }
  fake.performance[2] = { quality_samples: 3, degradation_percent: 100 }
  fake.performance[4] = { quality_samples: 3, degradation_percent: 0, paused: true }
  return capacity
}
it('强制补货：补货关闭时也下单，只处理指定分组，订单未结时仍可再次下单', async () => {
  // 「单次最多」为 2，强制补货仍只买 1 个。
  const two = { ...cfg, rules: [{ ...cfg.rules[0], limit: 2 }] }
  service.save({ ...two, enabled: false })
  await service.tick()
  expect(shop.buy).not.toHaveBeenCalled()
  await expect(service.forceBuy('99')).rejects.toThrow('分组没有补货规则')
  await service.forceBuy('2')
  expect(shop.buy).toHaveBeenCalledTimes(1)
  expect((shop.buy.mock.calls[0] as unknown[])[1]).toBe(1)
  expect(service.view().orders[0].state).toBe('waiting')
  // 原订单未结：自动检查仍暂停新购，强制补货照常下单。
  service.save(two)
  await service.tick()
  expect(shop.buy).toHaveBeenCalledTimes(1)
  await service.forceBuy('2')
  expect(shop.buy).toHaveBeenCalledTimes(2)
  expect(service.view().orders).toHaveLength(2)
})
it('目标并发按可用账号上限求和，缺口向上取整，同价优先质保长', async () => {
  capacityRule(171, true)
  shop.catalog.mockResolvedValueOnce([
    { ...product, price: 6900, minutes: 5 },
    { ...product, key: 'short', price: 7000, minutes: 30 },
    { ...product, key: 'winner', price: 7000 },
    product,
  ])
  shop.buy.mockResolvedValueOnce({ ...order, amount: 21000 })
  await service.tick()
  expect(service.view().decisions['2'].available).toBe(70)
  expect(service.view().orders[0]).toMatchObject({ key: 'winner', quantity: 3 })
})
it('7 天用量达到 95% 的账号已被调度器暂停，不计入并发并触发补货', async () => {
  capacityRule(171, true)
  const future = new Date(Date.now() + 3 * 86400_000).toISOString()
  const usage = (percent: number, resetAt: string | null) => ({ fiveHour: null, sevenDay: { percent, resetAt }, updatedAt: new Date().toISOString() })
  const listed = (u: ReturnType<typeof usage>) => [{ id: '1', usage: u }] as unknown as Awaited<ReturnType<typeof client.listAllAccounts>>
  const list = vi.spyOn(client, 'listAllAccounts')
  const rule = { ...cfg.rules[0], limit: 4, targetConcurrency: 171, excludeDegraded: true }
  list.mockResolvedValue(listed(usage(94.9, future)))
  expect((await service.preview(rule, 500)).available).toBe(70)
  list.mockResolvedValue(listed(usage(95, future)))
  const hit = await service.preview(rule, 500)
  expect(hit.available).toBe(0)
  expect(hit.message).toContain('1 个账号 7 天用量 ≥95%，已排除')
  list.mockResolvedValue(listed(usage(99, new Date(Date.now() - 1000).toISOString())))
  expect((await service.preview(rule, 500)).available).toBe(70)
})
it('weeklyExhausted：窗口已重置或快照过期且无未来重置时不算耗尽', () => {
  const now = Date.parse('2026-12-21T00:00:00Z')
  const u = (percent: number, resetAt: string | null, updatedAt: string | null) => ({ fiveHour: null, sevenDay: { percent, resetAt }, updatedAt })
  expect(weeklyExhausted(null, now)).toBe(false)
  expect(weeklyExhausted(u(96, null, '2026-12-20T23:00:00Z'), now)).toBe(true)
  expect(weeklyExhausted(u(96, null, '2026-12-20T21:00:00Z'), now)).toBe(false)
  expect(weeklyExhausted(u(96, '2026-12-23T00:00:00Z', '2026-12-20T21:00:00Z'), now)).toBe(true)
  expect(weeklyExhausted(u(96, '2026-12-20T23:59:00Z', '2026-12-20T23:59:00Z'), now)).toBe(false)
})
it('凭据失效（401）且守护仍会重试的账号计入并发，守护不再重试后触发补货', async () => {
  capacityRule(171, true)
  fake.performance[3] = { quality_samples: 3, degradation_percent: 0 }
  const rule = { ...cfg.rules[0], limit: 4, targetConcurrency: 171, excludeDegraded: true }
  let recovering = new Set(['3'])
  const guarded = new Restock(repo, client, runner, shop, bot, 'me@example.org', undefined, { recoverable: () => recovering })
  guarded.save(structuredClone({ ...cfg, rules: [rule] }))
  const waiting = await guarded.preview(rule, 500)
  expect(waiting.available).toBe(120)
  expect(waiting.message).toContain('1 个账号凭据失效，守护待恢复，已计入')
  recovering = new Set()
  expect((await guarded.preview(rule, 500)).available).toBe(70)
})
it('允许降智时计入降智账号，但仍排除暂停、不可用账号和重复记录', async () => {
  capacityRule(120, false)
  await service.tick()
  expect(service.view().decisions['2'].available).toBe(120)
  expect(shop.catalog).not.toHaveBeenCalled()
})
it('并发数据缺失不能触发采购，临下单恢复达标也不得采购', async () => {
  const caps = capacityRule(155, true)
  caps.pop()
  await service.tick()
  expect(shop.buy).not.toHaveBeenCalled()
  const fresh = capacityRule(155, true)
  shop.prepare.mockImplementationOnce(async () => {
    fresh[0].max_capacity = 155
    return { channel: 32, channelName: '支付宝', juuid: 'test', password: '' }
  })
  await service.tick()
  expect(shop.prepare).toHaveBeenCalledTimes(1)
  expect(shop.buy).not.toHaveBeenCalled()
})
it('单条规则试算只读，既不保存草稿也不下单或通知', async () => {
  capacityRule(500, true)
  const draft = { ...cfg.rules[0], targetConcurrency: 171, excludeDegraded: true, limit: 3 }
  const result = await service.preview(draft, 500)
  expect(result).toMatchObject({ available: 70, target: 171, quantity: 3, product: { key: product.key } })
  expect(service.view().settings.rules[0].targetConcurrency).toBe(500)
  expect(shop.buy).not.toHaveBeenCalled()
  expect(bot.send).not.toHaveBeenCalled()
})

it('分组 2：三条明确零样本的可用账号计入并发，并标明未检测的部分', async () => {
  const rule = { ...cfg.rules[0], targetConcurrency: 80, excludeDegraded: true }
  service.save({ ...cfg, rules: [rule] })
  const ids = [352, 436, 437, 438]
  vi.mocked(client.getOps).mockImplementation(async (path) => ({
    enabled: true,
    group: { 2: { group_id: 2, total_accounts: 4 } },
    account: ids.map((account_id) =>
      path.startsWith('concurrency?')
        ? { account_id, group_id: 2, max_capacity: account_id === 352 ? 3 : 50 }
        : { account_id, is_available: true },
    ),
  }))
  for (const id of ids)
    fake.performance[id] = { statistics_status: 'ready', paused: false, quality_samples: 0, degradation_percent: null }
  fake.performance[352] = { statistics_status: 'ready', paused: false, quality_samples: 2, degradation_percent: 0 }
  const result = await service.preview(rule, 500)
  expect(result).toMatchObject({ available: 153, quantity: 0 })
  expect(result.message).toContain('3 个账号无质检样本，计入 150 并发')
  await service.tick()
  expect(service.view().decisions['2']).toMatchObject({ available: 153, message: result.message })
  expect(shop.catalog).not.toHaveBeenCalled()
  expect(shop.buy).not.toHaveBeenCalled()
})

it('质量记录缺失、样本数和降智率冲突时仍暂停', async () => {
  capacityRule(200, true)
  for (const p of [
    undefined,
    { quality_samples: 2, degradation_percent: null, paused: false },
    { quality_samples: 0, degradation_percent: 50, paused: false },
    { quality_samples: 0, paused: false },
  ]) {
    const perf = new Map<string, Record<string, unknown>>()
    if (p) perf.set('1', p)
    perf.set('2', fake.performance[2])
    perf.set('4', fake.performance[4])
    vi.spyOn(client, 'getAccountPerformance').mockResolvedValueOnce(perf)
    await service.tick()
    expect(service.view().decisions['2'].message).toContain('质量数据不完整')
  }
  expect(shop.buy).not.toHaveBeenCalled()
})
it('按账号数检查时区分无样本、明确降智和暂停', async () => {
  capacityRule(200, true)
  service.save({ ...cfg, dryRun: true })
  fake.performance[1] = { statistics_status: 'ready', quality_samples: 0, paused: false, degradation_percent: null }
  await service.tick()
  expect(service.view().decisions['2'].available).toBe(1)
  expect(service.view().decisions['2'].message).toContain('1 个账号无质检样本')
  expect(service.view().decisions['2'].message).toContain('模拟')
})

it('首次读取时统计缓存正在刷新，本轮重读只统计新快照', async () => {
  capacityRule(80, true)
  const read = vi.spyOn(client, 'getAccountPerformance').mockResolvedValueOnce(
    new Map([
      ['1', { statistics_status: 'stale', quality_samples: 1, degradation_percent: 100, paused: false }],
      ['2', { statistics_status: 'pending', quality_samples: 0, degradation_percent: null, paused: false }],
      ['4', { paused: true }],
    ]),
  )
  fake.performance[2] = { statistics_status: 'ready', quality_samples: 0, degradation_percent: null, paused: false }
  await service.tick()
  expect(read).toHaveBeenCalledTimes(2)
  expect(service.view().decisions['2'].available).toBe(120)
  expect(shop.buy).not.toHaveBeenCalled()
})

it('保留店铺拒绝类别，飞书明确标出本地记录，不回显原始消息', async () => {
  const live = new Shop(async () => Response.json({ code: 0, msg: '联系方式至少6位! pw-example' }), 0)
  shop.buy.mockImplementationOnce(() =>
    live.buy(product, 1, 'owner@example.org', {
      channel: 32,
      channelName: '支付宝',
      password: 'pw-example',
      juuid: 'buyer',
    }),
  )
  await service.tick()
  const record = service.view().orders[0]
  expect(record.state).toBe('review')
  expect(record.message).toContain('联系方式')
  expect(record.message).toContain('0')
  expect(bot.send.mock.calls[0][0]).toContain('本地记录')
  expect(bot.send.mock.calls[0][2]).toBeUndefined()
  expect(JSON.stringify([record, bot.send.mock.calls])).not.toContain('pw-example')
})
it('付款链接无效仍保存店铺订单号，不发送异常网址', async () => {
  const live = new Shop(
    async () =>
      Response.json({ code: 1, data: { trade_no: 'T123', total_amount: 72, payurl: 'https://example.org/invalid' } }),
    0,
  )
  shop.buy.mockImplementationOnce(() =>
    live.buy(product, 1, 'owner@example.org', { channel: 32, channelName: '支付宝', password: 'p', juuid: 'buyer' }),
  )
  await service.tick()
  expect(service.view().orders[0]).toMatchObject({ state: 'review', trade: 'T123', url: '' })
  expect(bot.send.mock.calls[0][0]).toContain('编号 2372')
  expect(bot.send.mock.calls[0][2]).toBeUndefined()
})

it.each([
  [5600, 5740, true],
  [5600, 5880, true],
  [5600, 5320, true],
  [5600, 5881, false],
  [5600, 5319, false],
  [5600, 0, false],
  [1999, 2099, false],
  [1999, 2098, true],
] as const)('下单报价 %i 分，实付 %i 分，允许偏差含正负 5%% 边界', async (price, amount, accepted) => {
  shop.catalog.mockResolvedValueOnce([{ ...product, price }])
  shop.buy.mockResolvedValueOnce({ ...order, amount })
  await service.tick()
  const record = service.view().orders[0]
  expect(record.state).toBe(accepted ? 'waiting' : 'review')
  expect(record.url).toBe(accepted ? order.url : '')
  expect(bot.send.mock.calls[0][2]).toBe(accepted ? order.url : undefined)
  expect(repo.purchases<{ url: string }>()[0].url).toBe(order.url)
  if (amount > 0) {
    expect(record.amount).toBe(amount)
    expect(service.view().spent).toBe(amount)
    expect(bot.send.mock.calls[0][0]).not.toContain('¥')
  }
})
it('总价误差按整单计算，取货核对店铺返回的应付金额', async () => {
  service.save({ ...cfg, rules: [{ ...cfg.rules[0], limit: 2 }] })
  shop.buy.mockResolvedValueOnce({ ...order, amount: 15120 })
  await service.tick()
  expect(service.view().orders[0]).toMatchObject({ state: 'waiting', quantity: 2, amount: 15120 })
  await service.tick()
  expect(shop.delivery).toHaveBeenCalledWith(expect.objectContaining({ amount: 15120 }))
})
it.each([
  [73, 80, '预算'],
  [300, 73, '单价'],
] as const)('允许偏差不能突破预算 %i 或单价 %i', async (budget, price, reason) => {
  service.save({ ...cfg, budget, rules: [{ ...cfg.rules[0], price }] })
  shop.buy.mockResolvedValueOnce({ ...order, amount: 7380 })
  await service.tick()
  const record = service.view().orders[0]
  expect(record.state).toBe('review')
  expect(record.message).toContain(reason)
  expect(bot.send.mock.calls[0][2]).toBeUndefined()
})

it('旧版暂停的订单缺失付款链接时保留占用，不触发补单或重发', async () => {
  const legacy = {
    id: 'legacy',
    group: '2',
    created: Date.now(),
    state: 'review',
    notified: true,
    message: '订单金额与预期不符，暂停付款',
    trade: 'LDtest',
    url: '',
    price: 5600,
    quantity: 1,
    amount: 5740,
  }
  repo.savePurchase(legacy, true)
  await service.tick()
  expect(service.view().orders[0]).toMatchObject({ state: 'review', message: expect.stringContaining('原付款链接未保存') })
  expect(shop.buy).not.toHaveBeenCalled()
  expect(bot.send).not.toHaveBeenCalled()
})

it('运行日志缓冲只保留最近条目，最新在前，同时写入原日志器', () => {
  const base = { info: vi.fn(), warn: vi.fn() }
  const logs = new LogBuffer(3)
  const log = logs.wrap(base, 'restock')
  for (const n of [1, 2, 3, 4]) log.info({ n }, '第' + n + '条')
  log.warn({ error: 'x' }, '告警')
  expect(logs.list().map((e) => e.message)).toEqual(['告警', '第4条', '第3条'])
  expect(logs.list(1)[0]).toMatchObject({ level: 'warn', module: 'restock', fields: { error: 'x' } })
  expect(base.info).toHaveBeenCalledTimes(4)
  expect(base.warn).toHaveBeenCalledWith({ error: 'x' }, '告警')
})

describe('店铺清单配置', () => {
  it('只接受 wzyp.cn 的店铺地址', () => {
    expect(parseShopUrl('https://wzyp.cn/shop/TomAI')).toBe('TomAI')
    expect(parseShopUrl(' https://wzyp.cn/shop/Tom-AI_2/ ')).toBe('Tom-AI_2')
    expect(parseShopUrl('wzyp.cn/shop/TomAI')).toBe('TomAI')
    for (const bad of [
      'http://wzyp.cn/shop/TomAI',
      'https://evil.example/shop/TomAI',
      'https://wzyp.cn.evil.example/shop/TomAI',
      'https://user:pw@wzyp.cn/shop/TomAI',
      'https://wzyp.cn/item/abc',
      'https://wzyp.cn/shop/a',
      'https://pay.ldxp.cn/shop/TomAI',
      'TomAI',
    ])
      expect(() => parseShopUrl(bad)).toThrow()
  })

  it('核对店铺：读取第一个商品详情取得昵称', async () => {
    const calls: string[] = []
    const live = new Shop(
      vi.fn(async (url: any, init: any) => {
        calls.push(String(url).replace('https://wzyp.cn/shopApi/', ''))
        if (url.endsWith('/goodsList')) return Response.json({ code: 1, data: { total: 7, list: [{ goods_key: 'key1' }] } })
        if (url.endsWith('/goodsInfo')) {
          expect(JSON.parse(init.body).goods_key).toBe('key1')
          return Response.json({ code: 1, data: { user: { nickname: ' Foo🔥 ' } } })
        }
        throw Error('unexpected')
      }) as any,
      0,
    )
    expect(await live.inspect('Foo')).toEqual({ token: 'Foo', nickname: 'Foo🔥', products: 7 })
    expect(calls).toEqual(['Shop/goodsList', 'Shop/goodsInfo'])
    await expect(live.inspect('x')).rejects.toThrow('格式')
  })

  it('空店铺无法确认昵称', async () => {
    const live = new Shop(vi.fn(async () => Response.json({ code: 1, data: { total: 0, list: [] } })) as any, 0)
    await expect(live.inspect('Empty')).rejects.toThrow('昵称')
  })

  it('catalog 按传入清单的顺序分配优先级，商品带昵称', async () => {
    const live = new Shop(
      vi.fn(async (_: any, init: any) => {
        const { token } = JSON.parse(init.body)
        return Response.json({ code: 1, data: { total: 1, list: [{ ...row, goods_key: token + '1' }] } })
      }) as any,
      0,
    )
    const all = await live.catalog([
      { token: 'Zed', nickname: 'Z' },
      { token: 'Amy', nickname: 'A' },
    ])
    expect(all.map((p) => [p.shop, p.nickname, p.priority])).toEqual([
      ['Zed', 'Z', 0],
      ['Amy', 'A', 1],
    ])
  })

  it('默认清单、保存校验、只扫描启用的店铺', async () => {
    expect(service.view().settings.shops).toEqual([
      { token: 'GGBoy', nickname: 'GGBoy', enabled: true },
      { token: 'TomAI', nickname: 'TomAI🔥', enabled: true },
    ])
    const ok = { token: 'Foo', nickname: 'Foo🔥', enabled: true }
    for (const shops of [[], [ok, ok], [{ ...ok, enabled: false }], [{ ...ok, token: 'a b' }], [{ ...ok, nickname: '' }], 'x']) {
      expect(() => service.save({ ...cfg, shops: shops as any })).toThrow()
    }
    service.save({
      ...cfg,
      shops: [
        { ...ok, enabled: false },
        { token: 'TomAI', nickname: 'TomAI🔥', enabled: true },
        { token: 'GGBoy', nickname: 'GGBoy', enabled: true },
      ],
    })
    await service.scan()
    expect(shop.catalog).toHaveBeenLastCalledWith([
      { token: 'TomAI', nickname: 'TomAI🔥' },
      { token: 'GGBoy', nickname: 'GGBoy' },
    ])
  })

  it('有未结订单的店铺不能删除，只能停用', async () => {
    await service.tick()
    expect(service.view().orders[0]).toMatchObject({ shop: 'GGBoy', state: 'waiting' })
    const tom = { token: 'TomAI', nickname: 'TomAI🔥', enabled: true }
    expect(() => service.save({ ...cfg, shops: [tom] })).toThrow('未结订单')
    expect(() =>
      service.save({ ...cfg, shops: [{ token: 'GGBoy', nickname: 'GGBoy', enabled: false }, tom] }),
    ).not.toThrow()
  })

  it('接口核对店铺地址，地址错误返回 400', async () => {
    const app = (await import('fastify')).default()
    const { registerRestockApi } = await import('../src/routes/restock')
    registerRestockApi(app, service)
    const post = (url: string) => app.inject({ method: 'POST', url: '/api/restock/shops/inspect', payload: { url } })
    const good = await post('https://wzyp.cn/shop/Foo')
    expect(good.json().data).toEqual({ token: 'Foo', nickname: 'Foo🔥', products: 3 })
    const bad = await post('https://evil.example/shop/Foo')
    expect(bad.statusCode).toBe(400)
    expect(shop.inspect).toHaveBeenCalledTimes(1)
    await app.close()
  })
})

it('时间段目标为 0 时不下单，强制补货忽略时间段', async () => {
  const windows = [{ days: 'all' as const, start: '00:00', end: '24:00', target: 0 }]
  service.save({ ...cfg, rules: [{ ...cfg.rules[0], targetConcurrency: 100, windows }] })
  await service.tick()
  expect(shop.buy).not.toHaveBeenCalled()
  expect(service.view().decisions['2'].message).toContain('时间段 全部 00:00–24:00 目标 0')
  expect(() => service.save({ ...cfg, rules: [{ ...cfg.rules[0], windows }] })).toThrow('时间段无效')
})

it('并发不够先提高账号并发，目标归零或关闭开关后降回导入并发', async () => {
  const setup = () => {
    repo.setSetting('import', { concurrencyLimit: 25 })
    const rows = [{ account_id: 1, is_available: true }]
    vi.mocked(client.getOps).mockImplementation(async (path) => ({
      enabled: true,
      account: path.startsWith('concurrency?') ? [{ account_id: 1, group_id: 2, max_capacity: 25 }] : rows,
      group: { 2: { group_id: 2, total_accounts: 1 } },
    }))
    fake.performance[1] = { quality_samples: 3, degradation_percent: 0 }
  }
  setup()
  let concurrency = 25
  vi.spyOn(client, 'listAllAccounts').mockImplementation(async () => [{ id: '1', concurrency }] as never)
  vi.spyOn(client, 'listAccountGroups').mockResolvedValue(new Map([['1', [{ id: '2' }]]]) as never)
  const set = vi.spyOn(client, 'setConcurrency').mockImplementation(async (_, n) => {
    concurrency = n
  })
  const rule = { ...cfg.rules[0], targetConcurrency: 30, boost: true, maxConcurrency: 30 }
  service.save({ ...cfg, rules: [rule] })
  await service.tick()
  expect(set).toHaveBeenLastCalledWith('1', 30)
  expect(shop.buy).not.toHaveBeenCalled()
  service.save({ ...cfg, rules: [{ ...rule, boost: false, targetConcurrency: 1 }] })
  await service.tick()
  expect(set).toHaveBeenLastCalledWith('1', 25)
  expect(set).toHaveBeenCalledTimes(2)
})
it('检测失败时调用自动售后，结果写入订单备注', async () => {
  const complainant = { file: vi.fn(async () => ({ status: 'done' as const, note: '；已自动提交售后' })) }
  service = new Restock(repo, client, runner, shop, bot, 'me@example.org', undefined, undefined, complainant)
  shop.delivery.mockResolvedValueOnce(['bizonly@example.org----pw----MFA'])
  vi.spyOn(client, 'checkQuality').mockResolvedValue('fail')
  for (let i = 0; i < 4; i++) await service.tick()
  expect(complainant.file).toHaveBeenCalledTimes(1)
  expect(complainant.file.mock.calls[0]).toEqual([expect.anything(), [{ id: expect.any(String), label: 'bizonly@example.org' }]])
  expect(service.view().orders[0].message).toContain('已自动提交售后')
})
it('关闭自动售后开关后不提交', async () => {
  const complainant = { file: vi.fn(async () => ({ status: 'none' as const, note: '' })) }
  service = new Restock(repo, client, runner, shop, bot, 'me@example.org', undefined, undefined, complainant)
  service.save({ ...structuredClone(cfg), autoComplaint: false })
  shop.delivery.mockResolvedValueOnce(['bizonly@example.org----pw----MFA'])
  vi.spyOn(client, 'checkQuality').mockResolvedValue('fail')
  for (let i = 0; i < 4; i++) await service.tick()
  expect(service.view().orders[0].state).toBe('review')
  expect(complainant.file).not.toHaveBeenCalled()
})
it.each([
  [0, 16.7, 1],
  [20, 16.7, 0],
  [0, 0, 0],
])('质保期监控：阈值 %s，降智率 %s，提交 %s 次', async (complaintThreshold, rate, times) => {
  const complainant = { file: vi.fn(async () => ({ status: 'done' as const, note: '；已自动提交售后' })) }
  service = new Restock(repo, client, runner, shop, bot, 'me@example.org', undefined, undefined, complainant)
  service.save({ ...structuredClone(cfg), complaintThreshold })
  shop.delivery.mockResolvedValueOnce(['bizonly@example.org----pw----MFA'])
  vi.spyOn(client, 'checkQuality').mockResolvedValue('pass')
  vi.spyOn(client, 'getAccountPerformance').mockImplementation(async (ids) => new Map(ids.map((id) => [id, { degradation_percent: rate }])))
  for (let i = 0; i < 6; i++) await service.tick()
  expect(complainant.file).toHaveBeenCalledTimes(times)
  if (times) {
    expect(complainant.file.mock.calls[0]).toEqual([expect.anything(), [{ id: expect.any(String), label: 'bizonly@example.org' }], false])
    expect(JSON.stringify(bot.send.mock.calls)).toContain('质保期内降智率 16.7%；已自动提交售后')
  }
})

describe('缺号报警', () => {
  const alerts = () => bot.send.mock.calls.filter((c) => c[3] === 'Sub2API 缺号报警').map((c) => c[0] as string)
  const minute = 60_000
  // 只伪造 Date，定时器和网络请求保持真实。
  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-30T04:00:00Z') }))
  afterEach(() => {
    vi.useRealTimers()
    shop.catalog.mockImplementation(async () => [product])
  })
  const after = async (minutes: number) => {
    vi.setSystemTime(Date.now() + minutes * minute)
    await service.tick()
  }

  it('没有合格商品满 30 分钟才报警，2 小时内不重复，补足后发一条恢复通知', async () => {
    shop.catalog.mockResolvedValue([])
    await service.tick()
    await after(29)
    expect(alerts()).toHaveLength(0)
    await after(2)
    expect(alerts()).toHaveLength(1)
    expect(alerts()[0]).toContain('缺号 31 分钟')
    expect(alerts()[0]).toContain('可用账号 0 / 目标 2')
    expect(alerts()[0]).toContain('没有合格商品')
    await after(60)
    expect(alerts()).toHaveLength(1)
    await after(61)
    expect(alerts()).toHaveLength(2)
    vi.spyOn(service as any, 'inventory').mockResolvedValue({ name: '分组二', available: 5, changes: [], qualityNote: '' })
    await after(1)
    expect(alerts()[2]).toContain('缺号已恢复')
    await after(1)
    expect(alerts()).toHaveLength(3)
  })

  it('订单占住分组满 15 分钟报警，带订单号和处理动作', async () => {
    await service.tick()
    await after(14)
    expect(alerts()).toHaveLength(0)
    await after(2)
    expect(alerts()).toHaveLength(1)
    expect(alerts()[0]).toContain('订单 001 占住分组')
    expect(shop.buy).toHaveBeenCalledTimes(1)
  })

  it('预算不够与无货分开报告', async () => {
    service.save({ ...structuredClone(cfg), budget: 1 })
    await service.tick()
    await after(11)
    expect(alerts()[0]).toContain('今日预算不够')
  })

  it('监控查询失败时说明无法判断是否缺号', async () => {
    vi.spyOn(client, 'getOps').mockResolvedValue({ enabled: false })
    await service.tick()
    await after(31)
    expect(alerts()[0]).toContain('无法判断是否缺号')
    expect(alerts()[0]).toContain('监控未启用')
  })

  it('仅模拟时不报警；发送失败下一轮重发', async () => {
    shop.catalog.mockResolvedValue([])
    service.save({ ...structuredClone(cfg), dryRun: true })
    await service.tick()
    await after(60)
    expect(alerts()).toHaveLength(0)
    service.save(structuredClone(cfg))
    await service.tick()
    bot.send.mockRejectedValueOnce(Error('网络故障'))
    await after(31)
    await after(1)
    expect(alerts()).toHaveLength(2)
    await after(1)
    expect(alerts()).toHaveLength(2)
  })
})
