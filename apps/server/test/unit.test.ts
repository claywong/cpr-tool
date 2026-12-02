import { describe, expect, it } from 'vitest'
import { loadConfig, ConfigError } from '../src/config'
import { FieldCrypto } from '../src/db/crypto'
import { maskEmail, scrub } from '../src/lib/mask'
import { parseAccountLines } from '../src/lib/parse-accounts'

describe('parseAccountLines', () => {
  it('解析合法行并统一小写邮箱', () => {
    const r = parseAccountLines('A@Example.com----p----SECRET\n\nb@example.com----p2----S2')
    expect(r.accounts.map((a) => a.email)).toEqual(['a@example.com', 'b@example.com'])
    expect(r.skipped).toEqual([])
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

describe('mask', () => {
  it('邮箱脱敏', () => expect(maskEmail('orta@gmail.com')).toBe('o***@gmail.com'))
  it('scrub 清除 RT、JWT 与给定机密', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij'
    const out = scrub(`bad rt_abcdefghijklmnop and ${jwt} pw=hunter22`, ['hunter22'])
    expect(out).not.toMatch(/rt_abc|eyJ|hunter22/)
  })
})

describe('loadConfig', () => {
  const base = { cpr_url: 'http://x/', cpr_adminkey: 'k', TOOL_SECRET: Buffer.alloc(32, 1).toString('base64') }
  it('缺少必填项时抛出 ConfigError 并列出名称', () => {
    expect(() => loadConfig({})).toThrow(/cpr_url.*cpr_adminkey.*TOOL_SECRET/)
  })
  it('TOOL_SECRET 长度不对时报错', () => {
    expect(() => loadConfig({ ...base, TOOL_SECRET: 'abc' })).toThrow(ConfigError)
  })
  it('默认值', () => {
    const c = loadConfig(base)
    expect(c.cprUrl).toBe('http://x')
    expect(c.host).toBe('127.0.0.1')
    expect(c.batchSize).toBe(10)
    expect(c.headless).toBe(true)
  })
})
