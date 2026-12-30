import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Sub2apiClient, classifyError, type DataAccount } from '../src/clients/sub2api-client'
import { startFakeSub2api, type FakeSub2api } from './fake-sub2api'

/**
 * Sub2apiClient（对 sub2api 桩）。
 * @author wangzhong
 */
const dataAccount = (email: string, ws: string, plan = 'plus'): DataAccount => ({
  name: email, platform: 'openai', type: 'oauth',
  credentials: { email, chatgpt_account_id: ws, plan_type: plan, refresh_token: `rt_fake_${email.split('@')[0]}_0123456789` },
})

describe('classifyError', () => {
  it.each([
    [null, null],
    ['', null],
    ['Token revoked (401): Encountered invalidated oauth token', 'credential_invalid'],
    ['Token refresh failed (non-retryable): status 401', 'credential_invalid'],
    ['access_token_expired', 'access_token_expired'],
    ['access token expired', 'access_token_expired'],
    ['account_deactivated: banned', 'account_banned'],
    ['phone verification required', 'account_unverified'],
    ['upstream timeout', 'other'],
  ])('%j → %j', (message, reason) => expect(classifyError(message)).toBe(reason))
})

describe('Sub2apiClient（对 sub2api 桩）', () => {
  let fake: FakeSub2api
  let c: Sub2apiClient
  beforeEach(async () => {
    fake = await startFakeSub2api('KEY')
    c = new Sub2apiClient(fake.url, 'KEY', { retries: 0, backoffMs: 1 })
  })
  afterEach(async () => {
    await fake.close()
  })

  it('管理密钥错误时 ping 失败；正确时成功；网络不可达时给出原因', async () => {
    const bad = await new Sub2apiClient(fake.url, 'WRONG').ping()
    expect(bad.ok).toBe(false)
    expect(bad.message).toContain('401')
    expect(await c.ping()).toEqual({ ok: true, message: 'OK' })
    const down = await new Sub2apiClient('http://127.0.0.1:1', 'KEY', { timeoutMs: 2000 }).ping()
    expect(down).toMatchObject({ ok: false })
    expect(down.message).toContain('无法连接 sub2api')
  })

  it('listAccounts 返回优先级，并按 sortBy=priority 传给 sub2api', async () => {
    fake.seed('a@example.com', { priority: 5 })
    fake.seed('b@example.com', { priority: 2 })
    const c = new Sub2apiClient(fake.url, 'KEY', { retries: 0 })
    expect((await c.listAccounts({ sortBy: 'priority', sortOrder: 'asc' })).items.map((i) => i.priority)).toEqual([2, 5])
    expect((await c.listAccounts({ sortBy: 'priority', sortOrder: 'desc' })).items.map((i) => i.priority)).toEqual([5, 2])
  })

  it('listAccounts 区分状态与暂停：status=active 但调度开关关闭时 schedulable=false', async () => {
    const a = fake.seed('a@example.com')
    fake.seed('b@example.com')
    a.schedulable = false
    const c = new Sub2apiClient(fake.url, 'KEY', { retries: 0 })
    const items = (await c.listAccounts({})).items
    expect(items.find((i) => i.email === 'a@example.com')).toMatchObject({ status: 'active', schedulable: false, enabled: false })
    expect(items.find((i) => i.email === 'b@example.com')).toMatchObject({ status: 'active', schedulable: true, enabled: true })
  })

  it('listAccounts 返回并发上限与当前并发', async () => {
    fake.seed('a@example.com', { concurrency: 50, currentConcurrency: 3 })
    const c = new Sub2apiClient(fake.url, 'KEY', { retries: 0 })
    const [a] = (await c.listAccounts({ search: 'a@example.com' })).items
    expect(a).toMatchObject({ concurrency: 50, currentConcurrency: 3 })
  })

  it('listAccounts 映射 5h 与周限使用率快照；缺少字段时为 null', async () => {
    const a = fake.seed('a@example.com')
    a.extra = { ...a.extra, codex_5h_used_percent: 42, codex_5h_reset_at: '2026-12-18T10:00:00+08:00', codex_7d_used_percent: 7.5, codex_7d_reset_at: '2026-12-23T23:00:00+08:00', codex_usage_updated_at: '2026-12-18T02:00:00Z' }
    fake.seed('b@example.com')
    const c = new Sub2apiClient(fake.url, 'KEY', { retries: 0 })
    const items = (await c.listAccounts({})).items
    expect(items.find((i) => i.email === 'a@example.com')?.usage).toEqual({
      fiveHour: { percent: 42, resetAt: '2026-12-18T10:00:00+08:00' },
      sevenDay: { percent: 7.5, resetAt: '2026-12-23T23:00:00+08:00' },
      updatedAt: '2026-12-18T02:00:00Z',
    })
    expect(items.find((i) => i.email === 'b@example.com')?.usage).toBeNull()
  })

  it('listAccounts 映射字段：邮箱、工作空间、套餐、代理、错误原因；支持搜索和状态过滤', async () => {
    fake.seed('alice@example.com', { workspace: 'ws_1', plan: 'team', proxyId: 2 })
    fake.seed('bob@example.com', { status: 'error', errorMessage: 'Token revoked (401)' })
    const page = await c.listAccounts({ pageSize: 50 })
    expect(page.page).toMatchObject({ page: 1, total: 2, totalPages: 1 })
    expect(page.items[0]).toMatchObject({
      email: 'alice@example.com', status: 'active', errorReason: null, upstreamAccountId: 'ws_1',
      planType: 'team', outboundProxyId: '2', enabled: true, hasRefreshToken: true,
    })
    expect(page.items[1]).toMatchObject({ email: 'bob@example.com', status: 'error', errorReason: 'credential_invalid', enabled: false })
    expect((await c.listAccounts({ search: 'BOB' })).items.map((i) => i.email)).toEqual(['bob@example.com'])
    expect((await c.listAccounts({ status: 'error' })).items).toHaveLength(1)
  })

  it('listAllAccounts 自动翻页；findAccountsByEmail 只返回邮箱完全一致的账号（每个工作空间一条）', async () => {
    for (let i = 0; i < 205; i += 1) fake.seed(`u${i}@example.com`)
    fake.seed('u1@example.com', { workspace: 'ws_other' })
    expect(await c.listAllAccounts()).toHaveLength(206)
    const same = await c.findAccountsByEmail('U1@example.com')
    expect(same.map((a) => a.upstreamAccountId).sort()).toEqual(['ws_other', 'ws_p_u1'])
    expect(await c.findAccountsByEmail('nobody@example.com')).toEqual([])
  })

  it('listGroups 只返回 openai 分组', async () => {
    expect(await c.listGroups()).toEqual([
      { id: '2', name: 'codex', enabled: true, platform: 'openai' },
      { id: '7', name: 'codex_api', enabled: true, platform: 'openai' },
    ])
  })

  it('listProxies 返回账号数与启用状态，不含代理账号密码', async () => {
    fake.seed('alice@example.com', { proxyId: 2 })
    const list = await c.listProxies()
    expect(list.find((p) => p.id === '2')).toEqual({ id: '2', name: 'b', endpoint: 'socks5://10.0.0.2:8002', enabled: true, accountCount: 2 })
    expect(list.find((p) => p.id === '3')?.enabled).toBe(false)
    expect(JSON.stringify(list)).not.toMatch(/wspass|wsuser/)
  })

  it('listProxiesWithAuth 只取指定前缀且启用的代理，拼出带登录信息的 URL', async () => {
    fake.proxies[4].password = 'p@ss/1' // 特殊字符必须编码
    const list = await c.listProxiesWithAuth('ws_')
    expect(list.map((p) => p.name)).toEqual(['ws_us1', 'ws_us2']) // ws_off 已停用
    expect(list[0].url).toBe('socks5://wsuser1:wspass1@192.0.2.1:1080')
    expect(list[1].url).toBe('socks5://wsuser2:p%40ss%2F1@192.0.2.2:1081')
    expect(list[0]).toMatchObject({ endpoint: 'socks5://192.0.2.1:1080', enabled: true })
  })

  describe('importAccounts', () => {
    it('成功：创建账号并带上分组', async () => {
      const r = await c.importAccounts([dataAccount('alice@example.com', 'ws_1')], { groupIds: ['2'] })
      expect(r).toEqual({ kind: 'ok', created: 1 })
      expect(fake.accounts).toHaveLength(1)
      expect(fake.importBodies[0]).toMatchObject({ group_ids: [2], skip_default_group_bind: true })
      expect(fake.accounts[0].group_ids).toEqual([2])
    })
    it('HTTP 400 → rejected；account_failed > 0 → rejected 并带原因；错误信息不含令牌', async () => {
      fake.nextImport = 'reject'
      const r1 = await c.importAccounts([dataAccount('alice@example.com', 'ws_1')])
      expect(r1).toEqual({ kind: 'rejected', message: '请求参数不合法' })
      fake.nextImport = 'partial'
      const r2 = await c.importAccounts([dataAccount('alice@example.com', 'ws_1')])
      expect(r2).toMatchObject({ kind: 'rejected' })
      expect(JSON.stringify(r2)).toContain('凭据格式不合法')
      expect(JSON.stringify([r1, r2])).not.toContain('rt_fake')
    })
    it('连接被断开 → unknown；服务不可达 → unknown', async () => {
      fake.nextImport = 'unknown'
      expect((await c.importAccounts([dataAccount('alice@example.com', 'ws_1')])).kind).toBe('unknown')
      const down = new Sub2apiClient('http://127.0.0.1:1', 'KEY', { retries: 0, timeoutMs: 2000 })
      expect((await down.importAccounts([dataAccount('a@example.com', 'ws_1')])).kind).toBe('unknown')
    })
    it('5xx 退避重试：恢复后成功；一直失败则 rejected', async () => {
      const retrying = new Sub2apiClient(fake.url, 'KEY', { retries: 2, backoffMs: 1 })
      fake.import500 = 2
      expect(await retrying.importAccounts([dataAccount('alice@example.com', 'ws_1')])).toEqual({ kind: 'ok', created: 1 })
      fake.import500 = 5
      expect((await retrying.importAccounts([dataAccount('bob@example.com', 'ws_2')])).kind).toBe('rejected')
    })
  })

  it('setProxy 批量绑定代理；refreshCredentials 更新凭据并恢复 active；deleteAccounts 批量删除', async () => {
    const a = fake.seed('alice@example.com', { status: 'error', errorMessage: 'Token revoked' })
    const b = fake.seed('bob@example.com')
    await c.setProxy([String(a.id), String(b.id)], '2')
    expect(fake.bulkUpdates).toEqual([{ account_ids: [a.id, b.id], proxy_id: 2 }])
    expect(fake.accounts.map((x) => x.proxy_id)).toEqual([2, 2])

    await c.refreshCredentials(String(a.id), { refresh_token: 'new', email: 'alice@example.com' })
    expect(fake.updates[0]).toMatchObject({ id: a.id, body: { status: 'active' } })
    expect(a).toMatchObject({ status: 'active', error_message: '' })
    expect(a.credentials.refresh_token).toBe('new')

    await c.deleteAccounts([String(a.id)])
    expect(fake.deleted).toEqual([a.id])
    await c.deleteAccounts([]) // 空列表不发请求
    expect(fake.deleted).toEqual([a.id])
    fake.failDelete = true
    await expect(c.deleteAccounts([String(b.id)])).rejects.toThrow('删除 sub2api 账号失败')
  })
})

describe('qualityRecords：只有账号被隔离的轮次才算降智', () => {
  const row = (action: string, error = 'answer_mismatch') => ({
    started_at: '2026-12-30T04:00:00Z',
    status: error ? 'failed' : 'success',
    error_message: error,
    quality_action: action,
  })
  it.each([
    ['groups_removed', true],
    ['already_quarantined', true],
    ['scheduling_disabled', true],
    ['models_isolated', true],
    ['passed', false],
    ['inconclusive', false],
    ['failure_counted:1/2', false],
    ['', false],
  ])('动作 %s → %s', async (action, degraded) => {
    const call = async (url: unknown) =>
      Response.json(String(url).includes('/results') ? [row(action)] : [{ id: 1, account_id: 7, pelican_config: { quality: {} } }])
    const client = new Sub2apiClient('http://x', 'k', { retries: 0, fetchImpl: call as typeof fetch })
    expect((await client.qualityRecords('7', 0)).map((r) => r.degraded)).toEqual([degraded])
  })
})
