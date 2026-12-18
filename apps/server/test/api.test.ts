import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp, type BuiltApp } from '../src/app'
import type { AuthSiteClient } from '../src/clients/auth-site-client'
import { Sub2apiClient } from '../src/clients/sub2api-client'
import type { AppConfig } from '../src/config'
import { stubAuthSite } from './fake-auth-site'
import { startFakeSub2api, type FakeSub2api } from './fake-sub2api'

/**
 * HTTP 接口：sub2api 账号对照、分组与代理选项、导入配置、批量删除、重新导入。
 * @author wangzhong
 */
const baseConfig = (url: string): AppConfig => ({
  sub2apiUrl: url, sub2apiAdminKey: 'KEY', toolSecret: Buffer.alloc(32, 5), toolToken: null,
  host: '127.0.0.1', port: 0, authSiteUrl: 'unused', sessionSiteUrl: 'unused', batchSize: 10, batchTimeoutMs: 5000,
  headless: true, dbPath: ':memory:', publicDir: '/nonexistent',
})

describe('API：sub2api 账号与本地账号对照、重新导入', () => {
  let fake: FakeSub2api
  let built: BuiltApp
  beforeEach(async () => {
    fake = await startFakeSub2api('KEY')
    built = await buildApp({
      config: baseConfig(fake.url),
      authSite: stubAuthSite(),
      sub2api: new Sub2apiClient(fake.url, 'KEY', { retries: 0 }),
    })
  })
  afterEach(async () => {
    await built.app.close()
    await fake.close()
  })

  const json = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
    (await built.app.inject({ method, url, payload: payload as object | undefined })).json()

  it('健康检查返回 sub2api 连通状态', async () => {
    const res = await json('GET', '/api/health')
    expect(res.data.sub2api).toEqual({ ok: true, message: 'OK' })
  })

  it('sub2api 账号邮箱匹配本地账号时返回 localAccountId，否则为 null', async () => {
    fake.seed('alice@example.com')
    fake.seed('bob@example.com')
    await json('POST', '/api/accounts/import-text', { text: 'Alice@example.com----pw----MFA' })

    const res = await json('GET', '/api/sub2api/accounts')
    const byEmail = Object.fromEntries(res.data.items.map((i: { email: string }) => [i.email, i]))
    expect(byEmail['alice@example.com']).toMatchObject({ localAccountId: 1, localStatus: 'pending' })
    expect(byEmail['bob@example.com']).toMatchObject({ localAccountId: null, localStatus: null })
  })

  it('/api/sub2api/accounts 按优先级排序（升序、降序），非法排序参数返回 400', async () => {
    fake.seed('a@example.com', { priority: 30 })
    fake.seed('b@example.com', { priority: 10 })
    fake.seed('c@example.com', { priority: 20 })
    const order = async (q: string) => (await json('GET', `/api/sub2api/accounts?${q}`)).data.items.map((i: { priority: number }) => i.priority)
    expect(await order('sortBy=priority&sortOrder=asc')).toEqual([10, 20, 30])
    expect(await order('sortBy=priority&sortOrder=desc')).toEqual([30, 20, 10])
    expect(await order('')).toEqual([10, 20, 30]) // 不带参数：默认优先级从小到大
    // 添加时间排序
    fake.accounts[0].created_at = '2026-03-01T00:00:00+08:00'
    fake.accounts[1].created_at = '2026-01-01T00:00:00+08:00'
    fake.accounts[2].created_at = '2026-02-01T00:00:00+08:00'
    const emails = async (q: string) => (await json('GET', `/api/sub2api/accounts?${q}`)).data.items.map((i: { email: string }) => i.email)
    expect(await emails('sortBy=created_at&sortOrder=asc')).toEqual(['b@example.com', 'c@example.com', 'a@example.com'])
    expect(await emails('sortBy=created_at&sortOrder=desc')).toEqual(['a@example.com', 'c@example.com', 'b@example.com'])
    expect((await json('GET', '/api/sub2api/accounts?sortBy=name')).code).toBe(40001)
    expect((await json('GET', '/api/sub2api/accounts?sortBy=priority&sortOrder=up')).code).toBe(40001)
  })

  it('删除 sub2api 账号：单个、多个；已不存在视为成功；部分失败返回 502；非法 ID 返回 400', async () => {
    const a = fake.seed('a@example.com')
    const b = fake.seed('b@example.com')
    const c = fake.seed('c@example.com')
    const del = (ids: unknown, localIds?: unknown) => json('POST', '/api/sub2api/accounts/delete', { ids, localIds })

    expect((await del([String(a.id)])).data).toEqual({ deleted: 1, localRemoved: 0 })
    expect(fake.accounts.map((x) => x.id)).toEqual([b.id, c.id])
    expect((await del([String(a.id)])).code).toBe(200) // 已不存在：视为成功
    expect((await del([String(b.id), String(c.id)])).data).toEqual({ deleted: 2, localRemoved: 0 })
    expect(fake.accounts).toEqual([])

    fake.deleteErrorIds.push(99)
    const r = await del(['99'])
    expect(r.code).toBe(50201)
    expect(r.message).toContain('#99')
    for (const bad of [[], 'x', ['1x'], [1], Array.from({ length: 501 }, (_, i) => String(i + 1))]) {
      expect((await del(bad)).code).toBe(40001)
    }
    for (const bad of ['x', [1.5], ['1'], Array.from({ length: 501 }, (_, i) => i + 1)]) {
      expect((await del(['1'], bad)).code).toBe(40001)
    }
  })

  it('删除 sub2api 账号时可同步删除本地账号；sub2api 删除失败时本地保持原样', async () => {
    const add = async (email: string) => (await json('POST', '/api/accounts/import-text', { text: `${email}----pw----SECRET` })).data.addedIds[0] as number
    const [l1, l2, l3] = [await add('a@example.com'), await add('b@example.com'), await add('c@example.com')]
    const a = fake.seed('a@example.com')
    const b = fake.seed('b@example.com')
    const localCount = async () => (await json('GET', '/api/accounts')).data.total

    expect((await json('POST', '/api/sub2api/accounts/delete', { ids: [String(a.id)], localIds: [l1, l1] })).data).toEqual({ deleted: 1, localRemoved: 1 })
    expect(await localCount()).toBe(2)

    fake.deleteErrorIds.push(b.id)
    const r = await json('POST', '/api/sub2api/accounts/delete', { ids: [String(b.id)], localIds: [l2] })
    expect(r.code).toBe(50201)
    expect(await localCount()).toBe(2) // 本地保持原样
    expect(l3).toBeGreaterThan(0)
  })

  it('账号列表附带降智检测情况：未检测 / 无数据 / 正常 / 降智；性能接口失败时为 null', async () => {
    const none = fake.seed('none@example.com')
    const planned = fake.seed('planned@example.com')
    const good = fake.seed('good@example.com')
    const bad = fake.seed('bad@example.com')
    fake.qualityPlans.push({ account_id: planned.id, enabled: true }, { account_id: good.id, enabled: true }, { account_id: bad.id, enabled: true })
    fake.performance[good.id] = { degradation_percent: 0, quality_samples: 3 }
    fake.performance[bad.id] = { degradation_percent: 33.3, quality_samples: 3, paused: true }

    const byEmail = async () => Object.fromEntries((await json('GET', '/api/sub2api/accounts')).data.items.map((i: { email: string }) => [i.email, i]))
    let r = await byEmail()
    expect(r['none@example.com'].degradation).toEqual({ percent: null, samples: 0, paused: false, planEnabled: false })
    expect(r['planned@example.com'].degradation).toEqual({ percent: null, samples: 0, paused: false, planEnabled: true })
    expect(r['good@example.com'].degradation).toEqual({ percent: 0, samples: 3, paused: false, planEnabled: true })
    expect(r['bad@example.com'].degradation).toEqual({ percent: 33.3, samples: 3, paused: true, planEnabled: true })
    expect(none.id).toBeGreaterThan(0)

    fake.failPerformance = true
    r = await byEmail()
    expect(r['good@example.com'].degradation).toBeNull() // 附加信息失败不影响列表
    expect(Object.keys(r)).toHaveLength(4)
  })

  it('/api/sub2api/options 返回 openai 分组与代理（不含代理密码）', async () => {
    const res = await json('GET', '/api/sub2api/options')
    expect(res.data.groups.map((g: { id: string }) => g.id)).toEqual(['2', '7'])
    expect(res.data.proxies.map((p: { id: string }) => p.id)).toContain('11')
    expect(JSON.stringify(res)).not.toMatch(/wspass|wsuser/)
  })

  it('导入配置：读取默认值、保存、非法输入返回 400、未知分组返回 400', async () => {
    expect((await json('GET', '/api/settings')).data).toMatchObject({ groupIds: [], proxyMode: 'none', reuseProxy: true })
    const saved = await json('PUT', '/api/settings', { groupIds: ['2'], priority: 5 })
    expect(saved.data).toMatchObject({ groupIds: ['2'], priority: 5 })
    expect((await json('GET', '/api/settings')).data.groupIds).toEqual(['2'])
    const bad = await built.app.inject({ method: 'PUT', url: '/api/settings', payload: { priority: 0 } })
    expect(bad.statusCode).toBe(400)
    const unknown = await built.app.inject({ method: 'PUT', url: '/api/settings', payload: { groupIds: ['999'] } })
    expect(unknown.statusCode).toBe(400)
    expect(unknown.json().message).toContain('不存在这些分组')
  })

  describe('批量删除本地账号', () => {
    const del = async (payload: unknown) =>
      (await built.app.inject({ method: 'POST', url: '/api/accounts/delete', payload: payload as object })).json()
    const localEmails = async () => (await json('GET', '/api/accounts')).data.items.map((i: { email: string }) => i.email).sort()

    beforeEach(async () => {
      fake.seed('alice@example.com', { workspace: 'ws_a1' })
      fake.seed('alice@example.com', { workspace: 'ws_a2' }) // 同邮箱两个工作空间
      fake.seed('bob@example.com')
      await json('POST', '/api/accounts/import-text', { text: 'alice@example.com----pw----MFA\nbob@example.com----pw----MFA\ncarol@example.com----pw----MFA' })
    })

    it('只删本地：sub2api 不受影响', async () => {
      const r = await del({ ids: [1, 2] })
      expect(r.data).toEqual({ removed: 2, sub2apiRemoved: 0 })
      expect(await localEmails()).toEqual(['carol@example.com'])
      expect(fake.deleted).toEqual([])
    })

    it('同步删除 sub2api：删除同邮箱的全部账号（含各工作空间），其他邮箱不动', async () => {
      const r = await del({ ids: [1], deleteRemote: true })
      expect(r.data).toEqual({ removed: 1, sub2apiRemoved: 2 })
      expect(fake.accounts.map((a) => a.name)).toEqual(['bob@example.com'])
      expect(await localEmails()).toEqual(['bob@example.com', 'carol@example.com'])
    })

    it('本地账号在 sub2api 里没有账号：sub2apiRemoved 为 0', async () => {
      const r = await del({ ids: [3], deleteRemote: true })
      expect(r.data).toEqual({ removed: 1, sub2apiRemoved: 0 })
    })

    it('sub2api 删除失败：本地账号保持不变', async () => {
      fake.failDelete = true
      const res = await built.app.inject({ method: 'POST', url: '/api/accounts/delete', payload: { ids: [1], deleteRemote: true } })
      expect(res.statusCode).toBe(502)
      expect(await localEmails()).toEqual(['alice@example.com', 'bob@example.com', 'carol@example.com'])
    })

    it('参数不合法返回 400', async () => {
      for (const payload of [{}, { ids: [] }, { ids: ['a'] }, { ids: [1], deleteRemote: 'yes' }]) {
        const res = await built.app.inject({ method: 'POST', url: '/api/accounts/delete', payload })
        expect(res.statusCode).toBe(400)
      }
    })
  })

  it('带 Content-Type: application/json 但没有请求体的 POST/DELETE 不报 400', async () => {
    const headers = { 'content-type': 'application/json' }
    const check = await built.app.inject({ method: 'POST', url: '/api/guard/check', headers })
    expect(check.statusCode).toBe(200)
    const stop = await built.app.inject({ method: 'POST', url: '/api/jobs/999/stop', headers })
    expect(stop.statusCode).toBe(409) // 业务错误（任务不在运行），而不是请求体错误
    const del = await built.app.inject({ method: 'DELETE', url: '/api/accounts/999', headers })
    expect(del.statusCode).toBe(404)
    const bad = await built.app.inject({ method: 'POST', url: '/api/accounts/import-text', headers, payload: '{oops' })
    expect(bad.statusCode).toBe(400)
  })

  it('import-text 返回新增账号的 ID，可直接用于启动运行', async () => {
    const r = await json('POST', '/api/accounts/import-text', { text: 'a@example.com----p----M\nb@example.com----p----M' })
    expect(r.data.addedIds).toEqual([1, 2])
    const again = await json('POST', '/api/accounts/import-text', { text: 'a@example.com----p----M\nc@example.com----p----M' })
    // INSERT OR IGNORE 可能消耗自增号，所以只断言返回的 ID 对应真实的新账号
    expect(again.data.addedIds).toHaveLength(1)
    const list = await json('GET', '/api/accounts?search=c@example.com')
    expect(list.data.items.map((i: { id: number }) => i.id)).toEqual(again.data.addedIds)
    expect(again.data.skipped).toHaveLength(1)
  })

  it('import-text 带购买信息：本批账号保存套餐、价格（分）与精确到小时的过期时间', async () => {
    const plan = { planType: 'pro100', price: 19.9, expiresAt: '2027-01-15T10:30:45.678Z' }
    await json('POST', '/api/accounts/import-text', { text: 'a@example.com----p----M\nb@example.com----p----M', plan })
    await json('POST', '/api/accounts/import-text', { text: 'c@example.com----p----M' })
    const items = (await json('GET', '/api/accounts')).data.items as { email: string }[]
    const byEmail = Object.fromEntries(items.map((i) => [i.email, i]))
    const expected = { planType: 'pro100', priceCents: 1990, expiresAt: '2027-01-15T10:00:00.000Z' }
    expect(byEmail['a@example.com']).toMatchObject(expected)
    expect(byEmail['b@example.com']).toMatchObject(expected)
    expect(byEmail['c@example.com']).toMatchObject({ planType: null, priceCents: null, expiresAt: null })
  })

  it.each([
    [{ planType: 'gold' }, '套餐类型'],
    [{ price: -1 }, '购买价格'],
    [{ price: 1.234 }, '最多两位小数'],
    [{ price: '9' }, '购买价格'],
    [{ expiresAt: 'not-a-date' }, '过期时间'],
  ])('import-text 购买信息不合法 %j：返回 400 且不新增账号', async (plan, hint) => {
    const res = await built.app.inject({
      method: 'POST', url: '/api/accounts/import-text',
      payload: { text: 'a@example.com----p----M', plan },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().message).toContain(hint)
    expect((await json('GET', '/api/accounts')).data.total).toBe(0)
  })

  describe('PATCH /api/accounts/plan', () => {
    const patch = async (payload: unknown) => {
      const res = await built.app.inject({ method: 'PATCH', url: '/api/accounts/plan', payload: payload as object })
      return { status: res.statusCode, body: res.json() }
    }
    const byEmail = async () =>
      Object.fromEntries(
        ((await json('GET', '/api/accounts')).data.items as { email: string; expiresAt: string | null }[]).map((i) => [i.email, i]),
      )

    beforeEach(async () => {
      await json('POST', '/api/accounts/import-text', {
        text: 'a@example.com----p----M\nb@example.com----p----M',
        plan: { planType: 'plus', price: 10, expiresAt: '2027-01-01T08:00:00Z' },
      })
    })

    it('只更新传入的键，其余保持不变；null 清空该项', async () => {
      const r = await patch({ ids: [1], plan: { planType: 'pro200', expiresAt: null } })
      expect(r.status).toBe(200)
      expect(r.body.data).toEqual({ updated: 1 })
      const all = await byEmail()
      expect(all['a@example.com']).toMatchObject({ planType: 'pro200', priceCents: 1000, expiresAt: null })
      expect(all['b@example.com']).toMatchObject({ planType: 'plus', priceCents: 1000, expiresAt: '2027-01-01T08:00:00.000Z' })
    })

    it('过期时间取整到小时；不存在的账号 ID 不计入 updated', async () => {
      const r = await patch({ ids: [1, 2, 999], plan: { expiresAt: '2027-02-03T10:45:00Z' } })
      expect(r.body.data).toEqual({ updated: 2 })
      expect((await byEmail())['a@example.com'].expiresAt).toBe('2027-02-03T10:00:00.000Z')
    })

    it.each([
      [{ ids: [], plan: { price: 1 } }],
      [{ ids: [1], plan: {} }],
      [{ ids: [1], plan: { planType: 'gold' } }],
      [{ ids: [1], plan: { price: -5 } }],
      [{ ids: [1] }],
    ])('非法请求 %j 返回 400 且数据不变', async (payload) => {
      expect((await patch(payload)).status).toBe(400)
      expect((await byEmail())['a@example.com']).toMatchObject({ planType: 'plus', priceCents: 1000 })
    })
  })

  it('启动任务：不带参数运行待处理账号；对已导入账号再次运行只更新凭据，不新建账号', async () => {
    await json('POST', '/api/accounts/import-text', { text: 'alice@example.com----pw----MFA' })
    const first = await json('POST', '/api/jobs', {})
    expect(first.code).toBe(200)
    await built.runner.whenIdle()
    expect((await json('GET', '/api/accounts')).data.items[0]).toMatchObject({ status: 'imported', sub2apiAccountIds: '1' })
    expect(fake.accounts).toHaveLength(1)

    // sub2api 里的账号变成 error 后，「重新导入」才会授权并更新
    fake.accounts[0].status = 'error'
    fake.accounts[0].error_message = 'Token revoked'
    // 「重新导入」按钮对应的请求：只针对这一个账号
    const started = await json('POST', '/api/jobs', { accountIds: [1] })
    expect(started.code).toBe(200)
    await built.runner.whenIdle()
    expect(fake.accounts).toHaveLength(1)
    expect(fake.updates).toHaveLength(1)
    expect((await json('GET', '/api/accounts')).data.items[0]).toMatchObject({ status: 'imported', attempts: 2 })
  })
})

describe('API：任务运行中删除账号', () => {
  let fake: FakeSub2api
  let built: BuiltApp
  let release: () => void
  beforeEach(async () => {
    fake = await startFakeSub2api('KEY')
    const gate = new Promise<void>((resolve) => { release = resolve })
    // 授权被卡住，任务一直处于运行中
    const blockingAuth: AuthSiteClient = {
      authorizeBatch: async (accounts, opts) => {
        await gate
        return stubAuthSite().authorizeBatch(accounts, opts)
      },
    }
    built = await buildApp({
      config: baseConfig(fake.url),
      authSite: blockingAuth,
      sub2api: new Sub2apiClient(fake.url, 'KEY', { retries: 0 }),
    })
  })
  afterEach(async () => {
    release()
    await built.runner.whenIdle()
    await built.app.close()
    await fake.close()
  })

  it('只拦截属于运行中任务的账号，其他账号可以删除', async () => {
    const post = async (url: string, payload: unknown) =>
      built.app.inject({ method: 'POST', url, payload: payload as object })
    await post('/api/accounts/import-text', { text: 'a@example.com----p----M\nb@example.com----p----M' })
    const started = await post('/api/jobs', { accountIds: [1] })
    expect(started.statusCode).toBe(200)

    // 账号 1 在任务里：批量与单个删除都返回 409，且不删除
    const blockedBatch = await post('/api/accounts/delete', { ids: [1, 2] })
    expect(blockedBatch.statusCode).toBe(409)
    expect(blockedBatch.json().message).toContain('a@example.com')
    const blockedOne = await built.app.inject({ method: 'DELETE', url: '/api/accounts/1' })
    expect(blockedOne.statusCode).toBe(409)

    // 账号 2 不在任务里：可以删除
    const okBatch = await post('/api/accounts/delete', { ids: [2] })
    expect(okBatch.statusCode).toBe(200)
    expect(okBatch.json().data).toEqual({ removed: 1, sub2apiRemoved: 0 })
    const list = (await built.app.inject({ method: 'GET', url: '/api/accounts' })).json()
    expect(list.data.items.map((i: { email: string }) => i.email)).toEqual(['a@example.com'])
  })
})
