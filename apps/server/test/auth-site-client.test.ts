import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PlaywrightAuthSiteClient, emailOfDataAccount, parseSseChunk } from '../src/clients/auth-site-client'
import { startFakeAuthSite, type FakeSite } from './fake-auth-site'

/**
 * 转换站客户端：真实 Chromium + 转换站桩。
 * @author wangzhong
 */
describe('parseSseChunk / emailOfDataAccount', () => {
  it('解析事件名与 JSON；注释、无 data、非对象返回 null', () => {
    expect(parseSseChunk('event: summary\ndata: {"success":1}')).toEqual({ name: 'summary', data: { success: 1 } })
    expect(parseSseChunk('data: {"a":1}')).toEqual({ name: 'message', data: { a: 1 } })
    expect(parseSseChunk(': ping')).toBeNull()
    expect(parseSseChunk('event: x\ndata: not-json')).toBeNull()
    expect(parseSseChunk('data: 5')).toBeNull()
  })
  it('邮箱按 credentials.email、extra.email、name 的顺序取，并转小写', () => {
    const base = { platform: 'openai', type: 'oauth' }
    expect(emailOfDataAccount({ ...base, name: 'N@x.com', credentials: { email: 'A@X.com' } })).toBe('a@x.com')
    expect(emailOfDataAccount({ ...base, name: 'N@x.com', credentials: {}, extra: { email: 'B@X.com' } })).toBe('b@x.com')
    expect(emailOfDataAccount({ ...base, name: 'N@x.com', credentials: {} })).toBe('n@x.com')
  })
})

describe('PlaywrightAuthSiteClient（真实 Chromium + 转换站桩）', () => {
  let site: FakeSite
  beforeAll(async () => {
    site = await startFakeAuthSite()
  })
  afterAll(async () => {
    await site.close()
  })

  it('选自定义代理池提交一批账号：成功项拿到各工作空间的导出，失败项返回原因，进度按邮箱回调', async () => {
    const client = new PlaywrightAuthSiteClient(site.url, true)
    const progress: string[] = []
    const pool = ['socks5://u1:p1@192.0.2.1:1080', 'socks5://u2:p2@192.0.2.2:1081']
    const results = await client.authorizeBatch(
      [
        { email: 'alice@example.com', password: 'pw-a', mfaSecret: 'MFAA' },
        { email: 'fail-bob@example.com', password: 'pw-b', mfaSecret: 'MFAB' },
        { email: 'multi-carol@example.com', password: 'pw-c', mfaSecret: 'MFAC' },
      ],
      { proxyPool: pool, timeoutMs: 30_000, onProgress: (e, m) => progress.push(`${e}:${m}`) },
    )
    expect(site.submitted).toEqual(['alice@example.com', 'fail-bob@example.com', 'multi-carol@example.com'])
    expect(site.modes.at(-1)).toBe('pool')
    expect(site.pools.at(-1)?.split('\n')).toEqual(pool)

    const byEmail = Object.fromEntries(results.map((r) => [r.email, r]))
    expect(byEmail['alice@example.com'].status).toBe('success')
    expect(byEmail['alice@example.com'].accounts).toHaveLength(1)
    expect(byEmail['alice@example.com'].accounts?.[0].credentials).toMatchObject({
      email: 'alice@example.com', chatgpt_account_id: 'ws_p_alice', plan_type: 'plus',
    })
    expect(byEmail['fail-bob@example.com']).toMatchObject({ status: 'failed', errorMessage: '密码错误' })
    const carol = byEmail['multi-carol@example.com']
    expect(carol.status).toBe('success')
    expect(carol.accounts?.map((a) => a.credentials.chatgpt_account_id).sort()).toEqual(['ws_b_multi-carol', 'ws_p_multi-carol'])
    // 进度事件只带 id，客户端必须映射回邮箱
    expect(progress.some((p) => p.startsWith('alice@example.com:'))).toBe(true)
    expect(progress.join('\n')).not.toMatch(/pw-a|MFAA|p1/)
  })

  it('只有 Business 空间的账号：个人导出按钮不可用，仍拿到 Business 条目', async () => {
    const client = new PlaywrightAuthSiteClient(site.url, true)
    const [r] = await client.authorizeBatch(
      [{ email: 'bizonly@example.com', password: 'pw', mfaSecret: 'MFA' }],
      { proxyPool: [], timeoutMs: 30_000 },
    )
    expect(r.status).toBe('success')
    expect(r.accounts?.map((a) => a.credentials.plan_type)).toEqual(['team'])
  })

  it('代理池为空时不切换到代理池模式（用站点默认出口）', async () => {
    const client = new PlaywrightAuthSiteClient(site.url, true)
    await client.authorizeBatch([{ email: 'dave@example.com', password: 'pw', mfaSecret: 'MFA' }], { proxyPool: [], timeoutMs: 30_000 })
    expect(site.modes.at(-1)).toBe('direct')
    expect(site.pools.at(-1)).toBe('')
  })

  it('流水线成功但导出里没有该账号：失败并说明原因', async () => {
    const client = new PlaywrightAuthSiteClient(site.url, true)
    const [r] = await client.authorizeBatch(
      [{ email: 'noexport@example.com', password: 'pw', mfaSecret: 'MFA' }],
      { proxyPool: [], timeoutMs: 30_000 },
    )
    expect(r).toMatchObject({ status: 'failed' })
    expect(r.errorMessage).toContain('没有为该账号导出')
  })

  it('超时：流水线未结束时标记为失败并说明超时', async () => {
    site.delayMs = 5000
    try {
      const client = new PlaywrightAuthSiteClient(site.url, true)
      const [r] = await client.authorizeBatch(
        [{ email: 'carol@example.com', password: 'pw', mfaSecret: 'MFA' }],
        { proxyPool: [], timeoutMs: 1 },
      )
      expect(r.status).toBe('failed')
      expect(r.errorMessage).toContain('超时')
    } finally {
      site.delayMs = 50
    }
  })
})
