import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AuthSiteRouter } from '../src/clients/auth-router'
import {
  DEFAULT_CLIENT_ID, SessionStudioClient, decodeJwtPayload, enrichEntry, parseReloginStream,
} from '../src/clients/session-studio-client'
import type { DataAccount } from '../src/clients/sub2api-client'
import { startFakeSessionSite, type FakeStudio } from './fake-session-site'

/**
 * Session Studio 客户端：解析函数 + 真实 Chromium 对桩站点。
 * @author wangzhong
 */
const jwt = (claims: unknown) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`
const entry = (cred: Record<string, unknown>): DataAccount => ({ name: 'a@x.com', platform: 'openai', type: 'oauth', credentials: cred })

describe('parseReloginStream', () => {
  it('取最后一个 result：有 credential 为成功，否则带原因、详情与阶段', () => {
    const progress = JSON.stringify({ type: 'progress', status: 'queued' })
    const ok = JSON.stringify({ type: 'result', payload: { credential: { email: 'a@x.com' } } })
    expect(parseReloginStream(`${progress}\n${ok}\n`)).toEqual({ ok: true })
    const bad = JSON.stringify({ type: 'result', payload: { status: 'failed', message: '密码验证失败', stage: 'password', detail: '被拒绝' } })
    expect(parseReloginStream(`${progress}\n${bad}`)).toEqual({ ok: false, reason: '密码验证失败：被拒绝（阶段：password）' })
  })
  it('失败结果缺少 message：依次取 error_code、步骤事件，再退回字段清单，不得只写「登录失败」', () => {
    const fail = (payload: object) => parseReloginStream(JSON.stringify({ type: 'result', payload }))
    expect(fail({ status: 'failed', error_code: 'proxy_blocked' })).toEqual({ ok: false, reason: 'proxy_blocked' })
    expect(fail({ status: 'failed', events: [{ message: '输入密码' }, { message: '页面要求验证' }] })).toEqual({
      ok: false, reason: '最后一步：页面要求验证',
    })
    expect(fail({ status: 'failed', events: [] })).toEqual({
      ok: false, reason: '登录失败（站点没有返回错误信息，状态 failed，响应字段 status,events）',
    })
  })
  it('没有 result 或内容不是 JSON：返回 null', () => {
    expect(parseReloginStream('')).toBeNull()
    expect(parseReloginStream('not json\n{"type":"progress"}')).toBeNull()
  })
})

describe('decodeJwtPayload / enrichEntry', () => {
  it('解码载荷；非 JWT 返回 null', () => {
    expect(decodeJwtPayload(jwt({ a: 1 }))).toEqual({ a: 1 })
    expect(decodeJwtPayload('x')).toBeNull()
    expect(decodeJwtPayload(5)).toBeNull()
  })
  it('补 client_id、expires_at、organization_id；已有字段不覆盖', () => {
    const e = enrichEntry(entry({
      access_token: jwt({ client_id: 'app_x', exp: 1798000000 }),
      id_token: jwt({ 'https://api.openai.com/auth': { organizations: [{ id: 'o1' }, { id: 'o2', is_default: true }] } }),
    }))
    expect(e.credentials).toMatchObject({ client_id: 'app_x', expires_at: '2026-12-23T04:26:40Z', organization_id: 'o2' })
    const keep = enrichEntry(entry({ access_token: jwt({ exp: 1798000000 }), client_id: 'mine', expires_at: 'E', organization_id: 'O' }))
    expect(keep.credentials).toMatchObject({ client_id: 'mine', expires_at: 'E', organization_id: 'O' })
  })
  it('令牌里没有 client_id 时用默认值；没有 exp 与组织时不加字段', () => {
    const e = enrichEntry(entry({ access_token: 'opaque' }))
    expect(e.credentials.client_id).toBe(DEFAULT_CLIENT_ID)
    expect(e.credentials).not.toHaveProperty('expires_at')
    expect(e.credentials).not.toHaveProperty('organization_id')
  })
})

describe('AuthSiteRouter', () => {
  it('每次调用都读取当前通道', async () => {
    const calls: string[] = []
    const mk = (name: string) => ({ authorizeBatch: async () => { calls.push(name); return [] } })
    let current: 'convert' | 'session' = 'convert'
    const router = new AuthSiteRouter({ convert: mk('convert'), session: mk('session') }, () => current)
    await router.authorizeBatch([], { proxyPool: [], timeoutMs: 1 })
    current = 'session'
    await router.authorizeBatch([], { proxyPool: [], timeoutMs: 1 })
    expect(calls).toEqual(['convert', 'session'])
  })
})

describe('SessionStudioClient（真实 Chromium + 桩站点）', () => {
  let site: FakeStudio
  beforeAll(async () => { site = await startFakeSessionSite() })
  afterAll(async () => { await site.close() })

  it('成功项带补全后的凭据；失败项带原因；邮箱验证码账号被取消并记为失败；多账号用并发模式', async () => {
    const client = new SessionStudioClient(site.url, true)
    const progress: string[] = []
    const results = await client.authorizeBatch(
      [
        { email: 'alice@example.com', password: 'pw-a', mfaSecret: 'MFAA' },
        { email: 'fail-bob@example.com', password: 'pw-b', mfaSecret: 'MFAB' },
        { email: 'mailcode@example.com', password: 'pw-c', mfaSecret: 'MFAC' },
        { email: 'noexport@example.com', password: 'pw-d', mfaSecret: 'MFAD' },
      ],
      { proxyPool: ['socks5://u:p@192.0.2.1:1080'], timeoutMs: 30_000, onProgress: (e, m) => progress.push(`${e}:${m}`) },
    )
    const by = Object.fromEntries(results.map((r) => [r.email, r]))
    expect(by['alice@example.com'].status).toBe('success')
    expect(by['alice@example.com'].accounts).toHaveLength(1)
    expect(by['alice@example.com'].accounts?.[0].credentials).toMatchObject({
      email: 'alice@example.com', chatgpt_account_id: 'ws_alice', plan_type: 'plus',
      client_id: 'app_fake_client', expires_at: '2026-12-23T04:26:40Z', organization_id: 'org-default',
    })
    expect(by['fail-bob@example.com']).toMatchObject({ status: 'failed' })
    expect(by['fail-bob@example.com'].errorMessage).toContain('密码验证失败')
    expect(by['mailcode@example.com'].errorMessage).toContain('邮箱验证码')
    expect(by['noexport@example.com'].errorMessage).toContain('没有导出')
    expect(site.concurrency).toContain('2')
    expect(JSON.stringify(results)).not.toMatch(/pw-a|MFAA/)
    expect(progress.some((p) => p.startsWith('alice@example.com:'))).toBe(true)
  })

  it('超时：站点没有返回结果的账号记为失败', async () => {
    const client = new SessionStudioClient(site.url, true)
    const [r] = await client.authorizeBatch([{ email: 'mailcode-x@example.com', password: 'p', mfaSecret: 'M' }], { proxyPool: [], timeoutMs: 1 })
    expect(r.status).toBe('failed')
  })
})
