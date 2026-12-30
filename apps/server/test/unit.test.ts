import { describe, expect, it } from 'vitest'
import { loadConfig, ConfigError } from '../src/config'
import { FieldCrypto } from '../src/db/crypto'
import { scrub } from '../src/lib/mask'
import { formatCst } from '../src/services/guard'
import { parseAccountLines } from '../src/lib/parse-accounts'
import { AuthSiteRouter, type AuthProvider } from '../src/clients/auth-router'
import type { AuthInput, AuthResult, AuthSiteClient } from '../src/clients/auth-site-client'

describe('parseAccountLines', () => {
  it('解析合法行并统一小写邮箱', () => {
    const r = parseAccountLines('A@Example.com----p----SECRET\n\nb@example.com----p2----S2')
    expect(r.accounts.map((a) => a.email)).toEqual(['a@example.com', 'b@example.com'])
    expect(r.skipped).toEqual([])
  })
  it('只取前三段，之后的内容（如接码链接）丢弃；不足三段仍然跳过', () => {
    const r = parseAccountLines(
      'a@example.com----p----S----https://free.5x.team/api/free/pickup/icloud/inbox/abc\nb@example.com----p----S----extra----more\nc@example.com----p',
    )
    expect(r.accounts).toEqual([
      { email: 'a@example.com', password: 'p', mfaSecret: 'S' },
      { email: 'b@example.com', password: 'p', mfaSecret: 'S' },
    ])
    expect(r.skipped.map((s) => s.line)).toEqual([3])
  })
  it('跳过格式错误、空字段、重复邮箱，且原因不含机密', () => {
    const r = parseAccountLines('bad line\nx@example.com----p----\nnot-email----p----s\na@example.com----p----s\nA@example.com----p----s')
    expect(r.accounts).toHaveLength(1)
    expect(r.skipped.map((s) => s.line)).toEqual([1, 2, 3, 5])
    expect(JSON.stringify(r.skipped)).not.toContain('----p')
  })
})

describe('FieldCrypto', () => {
  const key = Buffer.alloc(32, 7)
  it('加解密往返，且每次密文不同', () => {
    const c = new FieldCrypto(key)
    const a = c.encrypt('密码-123')
    expect(c.decrypt(a)).toBe('密码-123')
    expect(a.equals(c.encrypt('密码-123'))).toBe(false)
  })
  it('密文被篡改时解密失败', () => {
    const c = new FieldCrypto(key)
    const a = c.encrypt('x')
    a[a.length - 1] ^= 1
    expect(() => c.decrypt(a)).toThrow()
  })
})

describe('scrub', () => {
  it('scrub 清除 RT、JWT 与给定机密', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij'
    const out = scrub(`bad rt_abcdefghijklmnop and ${jwt} pw=hunter22`, ['hunter22'])
    expect(out).not.toMatch(/rt_abc|eyJ|hunter22/)
  })
})

describe('loadConfig', () => {
  const base = { sub2api_url: 'http://x/', sub2api_adminkey: 'k', TOOL_SECRET: Buffer.alloc(32, 1).toString('base64') }
  it('缺少必填项时抛出 ConfigError 并列出名称', () => {
    expect(() => loadConfig({})).toThrow(/sub2api_url.*sub2api_adminkey.*TOOL_SECRET/)
  })
  it('TOOL_SECRET 长度不对时报错', () => {
    expect(() => loadConfig({ ...base, TOOL_SECRET: 'abc' })).toThrow(ConfigError)
  })
  it('默认值', () => {
    const c = loadConfig(base)
    expect(c.sub2apiUrl).toBe('http://x')
    expect(c.sub2apiAdminKey).toBe('k')
    expect(c.authSiteUrl).toBe('https://convert.yaoheqi.xyz/')
    expect(c.sessionSiteUrl).toBe('https://session.ameng2027.xyz/')
    expect(c.host).toBe('127.0.0.1')
    expect(c.batchSize).toBe(10)
    expect(c.headless).toBe(true)
  })
})

describe('formatCst', () => {
  it('UTC 时间转东八区', () => {
    expect(formatCst('2026-12-02T05:08:09.163Z')).toBe('2026-12-02 13:08:09')
    expect(formatCst('2026-12-02T20:30:00Z')).toBe('2026-12-03 04:30:00') // 跨日
  })
})

describe('AuthSiteRouter：转换站 Turnstile 失败时改用 Session Studio', () => {
  const input = (email: string): AuthInput => ({ email, password: 'pw-secret', mfaSecret: 'MFASECRET' })
  const accounts = [input('a@example.com'), input('b@example.com'), input('c@example.com')]
  const opts = { proxyPool: [], timeoutMs: 1000 }
  const convertResults: AuthResult[] = [
    { email: 'a@example.com', status: 'success', accounts: [] },
    { email: 'b@example.com', status: 'failed', errorMessage: 'OpenAI 登录触发 Turnstile，自动求解失败' },
    { email: 'c@example.com', status: 'failed', errorMessage: '密码错误' },
  ]
  const setup = (provider: AuthProvider, session: AuthSiteClient['authorizeBatch']) => {
    const calls: string[][] = []
    const router = new AuthSiteRouter(
      {
        convert: { authorizeBatch: async () => convertResults },
        session: {
          authorizeBatch: (batch, o) => {
            calls.push(batch.map((a) => a.email))
            return session(batch, o)
          },
        },
      },
      () => provider,
    )
    return { router, calls }
  }

  it('只重做 Turnstile 账号，成功时用 Session Studio 的结果', async () => {
    const { router, calls } = setup('convert', async () => [{ email: 'b@example.com', status: 'success', accounts: [] }])
    const out = await router.authorizeBatch(accounts, opts)
    expect(calls).toEqual([['b@example.com']])
    expect(out.map((r) => r.status)).toEqual(['success', 'success', 'failed'])
  })

  it('Session Studio 也失败或抛错时，保留两边原因，其他账号结果不变', async () => {
    const failed = setup('convert', async () => [{ email: 'b@example.com', status: 'failed', errorMessage: '该账号需要邮箱验证码' }])
    expect((await failed.router.authorizeBatch(accounts, opts))[1].errorMessage).toMatch(/Turnstile.*Session Studio：该账号需要邮箱验证码/)

    const crashed = setup('convert', async () => {
      throw new Error('页面打不开 pw-secret')
    })
    const out = await crashed.router.authorizeBatch(accounts, opts)
    expect(out[0].status).toBe('success')
    expect(out[1].errorMessage).toContain('页面打不开')
    expect(out[1].errorMessage).not.toContain('pw-secret')
  })

  it('当前通道是 Session Studio 时只调用一次', async () => {
    const { router, calls } = setup('session', async () => convertResults)
    await router.authorizeBatch(accounts, opts)
    expect(calls).toHaveLength(1)
  })
})
