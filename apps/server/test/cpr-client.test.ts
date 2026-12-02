import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CprClient } from '../src/clients/cpr-client'
import { startFakeCpr, type FakeCpr } from './fake-cpr'

describe('CprClient（对 cpr 桩）', () => {
  let cpr: FakeCpr
  beforeEach(async () => {
    cpr = await startFakeCpr('KEY')
  })
  afterEach(async () => {
    await cpr.close()
  })

  it('管理密钥错误时 ping 失败', async () => {
    const r = await new CprClient(cpr.url, 'WRONG').ping()
    expect(r.ok).toBe(false)
    expect(r.message).toContain('401')
  })

  it('导入成功返回 accountIds', async () => {
    const c = new CprClient(cpr.url, 'KEY')
    expect(await c.ping()).toMatchObject({ ok: true })
    const r = await c.importRefreshToken('rt_fake_alice_0123456789')
    expect(r).toEqual({ kind: 'ok', accountIds: ['acct_1'] })
    expect(await c.findAccountByEmail('alice@example.com')).toBe('acct_1')
    expect(await c.findAccountByEmail('nobody@example.com')).toBeNull()
  })

  it('code 50202 返回 unknown，4xx 返回 rejected，错误信息不含 RT', async () => {
    const c = new CprClient(cpr.url, 'KEY', { retries: 0 })
    cpr.nextImport = 'unknown'
    expect((await c.importRefreshToken('rt_fake_bob_0123456789')).kind).toBe('unknown')
    cpr.nextImport = 'reject'
    const r = await c.importRefreshToken('rt_fake_bob_0123456789')
    expect(r.kind).toBe('rejected')
    expect(JSON.stringify(r)).not.toContain('rt_fake')
  })

  it('网络不可达返回 unknown', async () => {
    const c = new CprClient('http://127.0.0.1:1', 'KEY', { retries: 0, timeoutMs: 2000 })
    expect((await c.importRefreshToken('rt_fake_x_0123456789')).kind).toBe('unknown')
  })

  it('listAccounts 返回 cpr 中的账号并补全缺省字段', async () => {
    const c = new CprClient(cpr.url, 'KEY')
    await c.importRefreshToken('rt_fake_alice_0123456789')
    const page = await c.listAccounts({ page: 1, pageSize: 50 })
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({ id: 'acct_1', email: 'alice@example.com', hasRefreshToken: false })
    expect(page.page.total).toBe(1)
  })
})
