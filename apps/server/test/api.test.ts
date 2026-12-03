import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp, type BuiltApp } from '../src/app'
import type { AuthSiteClient } from '../src/clients/auth-site-client'
import { CprClient } from '../src/clients/cpr-client'
import type { AppConfig } from '../src/config'
import { startFakeCpr, type FakeCpr } from './fake-cpr'

/** 授权站桩：不启动浏览器，按邮箱返回固定 RT。 */
const stubAuth: AuthSiteClient = {
  authorizeBatch: async (accounts) =>
    accounts.map((a) => ({ email: a.email, status: 'success' as const, refreshToken: `rt_fake_${a.email.split('@')[0]}_0123456789` })),
}

describe('API：cpr 账号与本地账号对照、重新导入', () => {
  let cpr: FakeCpr
  let built: BuiltApp
  beforeEach(async () => {
    cpr = await startFakeCpr('KEY')
    const config: AppConfig = {
      cprUrl: cpr.url, cprAdminKey: 'KEY', toolSecret: Buffer.alloc(32, 5), toolToken: null,
      host: '127.0.0.1', port: 0, authSiteUrl: 'unused', batchSize: 10, batchTimeoutMs: 5000,
      headless: true, dbPath: ':memory:', publicDir: '/nonexistent',
    }
    built = await buildApp({ config, authSite: stubAuth, cpr: new CprClient(cpr.url, 'KEY', { retries: 0 }) })
  })
  afterEach(async () => {
    await built.app.close()
    await cpr.close()
  })

  const json = async (method: 'GET' | 'POST', url: string, payload?: unknown) =>
    (await built.app.inject({ method, url, payload: payload as object | undefined })).json()

  it('cpr 账号邮箱匹配本地账号时返回 localAccountId，否则为 null', async () => {
    // cpr 中已有 alice 与 bob；本地只有 alice
    const c = new CprClient(cpr.url, 'KEY')
    await c.importRefreshToken('rt_fake_alice_0123456789')
    await c.importRefreshToken('rt_fake_bob_0123456789')
    await json('POST', '/api/accounts/import-text', { text: 'Alice@example.com----pw----MFA' })

    const res = await json('GET', '/api/cpr/accounts')
    const byEmail = Object.fromEntries(res.data.items.map((i: { email: string }) => [i.email, i]))
    expect(byEmail['alice@example.com']).toMatchObject({ localAccountId: 1, localStatus: 'pending' })
    expect(byEmail['bob@example.com']).toMatchObject({ localAccountId: null, localStatus: null })
  })

  describe('批量删除本地账号', () => {
    const del = async (payload: unknown) =>
      (await built.app.inject({ method: 'POST', url: '/api/accounts/delete', payload: payload as object })).json()
    const localEmails = async () => (await json('GET', '/api/accounts')).data.items.map((i: { email: string }) => i.email).sort()

    beforeEach(async () => {
      const c = new CprClient(cpr.url, 'KEY')
      await c.importRefreshToken('rt_fake_alice_0123456789')
      cpr.directory.push({ id: 'acct_alice_free', email: 'alice@example.com', accountId: 'ws_free', planTypeDisplay: 'Free', status: 'normal' })
      await c.importRefreshToken('rt_fake_bob_0123456789')
      await json('POST', '/api/accounts/import-text', { text: 'alice@example.com----pw----MFA\nbob@example.com----pw----MFA\ncarol@example.com----pw----MFA' })
    })

    it('只删本地：cpr 不受影响', async () => {
      const r = await del({ ids: [1, 2] })
      expect(r.data).toEqual({ removed: 2, cprRemoved: 0 })
      expect(await localEmails()).toEqual(['carol@example.com'])
      expect(cpr.deleted).toEqual([])
    })

    it('同步删除 cpr：删除同邮箱的全部 cpr 账号，其他邮箱不动', async () => {
      const r = await del({ ids: [1], deleteCpr: true })
      expect(r.data).toEqual({ removed: 1, cprRemoved: 2 }) // alice 在 cpr 有 2 条
      expect(cpr.directory.map((d) => d.email)).toEqual(['bob@example.com'])
      expect(await localEmails()).toEqual(['bob@example.com', 'carol@example.com'])
    })

    it('本地账号在 cpr 里没有账号：cprRemoved 为 0', async () => {
      const r = await del({ ids: [3], deleteCpr: true })
      expect(r.data).toEqual({ removed: 1, cprRemoved: 0 })
    })

    it('cpr 删除失败：本地账号保持不变', async () => {
      cpr.failDelete = true
      const res = await built.app.inject({ method: 'POST', url: '/api/accounts/delete', payload: { ids: [1], deleteCpr: true } })
      expect(res.statusCode).toBe(502)
      expect(await localEmails()).toEqual(['alice@example.com', 'bob@example.com', 'carol@example.com'])
    })

    it('参数不合法返回 400', async () => {
      for (const payload of [{}, { ids: [] }, { ids: ['a'] }, { ids: [1], deleteCpr: 'yes' }]) {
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

  it('对已导入的本地账号再次运行：重新授权并导入，cpr 请求再次发出', async () => {
    await json('POST', '/api/accounts/import-text', { text: 'alice@example.com----pw----MFA' })
    await json('POST', '/api/jobs', {})
    await built.runner.whenIdle()
    expect((await json('GET', '/api/accounts')).data.items[0].status).toBe('imported')

    // 按钮对应的请求：只针对这一个账号
    const started = await json('POST', '/api/jobs', { accountIds: [1] })
    expect(started.code).toBe(200)
    await built.runner.whenIdle()
    expect(cpr.imports).toHaveLength(2)
    expect((await json('GET', '/api/accounts')).data.items[0]).toMatchObject({ status: 'imported', attempts: 2 })
  })
})
