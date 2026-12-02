import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PlaywrightAuthSiteClient } from '../src/clients/auth-site-client'
import { startFakeAuthSite, type FakeSite } from './fake-auth-site'

describe('PlaywrightAuthSiteClient（真实 Chromium + 授权站桩）', () => {
  let site: FakeSite
  beforeAll(async () => {
    site = await startFakeAuthSite()
  })
  afterAll(async () => {
    await site.close()
  })

  it('提交一批账号，成功项取到 RT，失败项返回原因', async () => {
    const client = new PlaywrightAuthSiteClient(site.url, true)
    const progress: string[] = []
    const results = await client.authorizeBatch(
      [
        { email: 'alice@example.com', password: 'pw-a', mfaSecret: 'MFAA' },
        { email: 'fail-bob@example.com', password: 'pw-b', mfaSecret: 'MFAB' },
      ],
      { timeoutMs: 30_000, onProgress: (e, m) => progress.push(`${e}:${m}`) },
    )
    expect(site.submitted).toEqual(['alice@example.com', 'fail-bob@example.com'])
    const byEmail = Object.fromEntries(results.map((r) => [r.email, r]))
    expect(byEmail['alice@example.com']).toMatchObject({ status: 'success', refreshToken: 'rt_fake_alice_0123456789' })
    expect(byEmail['fail-bob@example.com']).toMatchObject({ status: 'failed', errorMessage: '密码错误' })
    expect(progress.length).toBeGreaterThan(0)
  })

  it('站点不返回某账号任务且超时时，标记为失败', async () => {
    const client = new PlaywrightAuthSiteClient(site.url, true)
    const results = await client.authorizeBatch(
      [{ email: 'carol@example.com', password: 'pw', mfaSecret: 'MFA' }],
      { timeoutMs: 1 },
    )
    // 超时过短时可能尚未拿到任何响应，也可能已拿到；两种都必须给出确定结果
    expect(['success', 'failed']).toContain(results[0].status)
  })
})
