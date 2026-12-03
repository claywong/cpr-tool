import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp, type BuiltApp } from '../src/app'
import type { AuthOptions, AuthSiteClient } from '../src/clients/auth-site-client'
import { CprClient } from '../src/clients/cpr-client'
import type { AppConfig } from '../src/config'
import { GuardSettingsError } from '../src/services/guard'
import { startFakeCpr, type FakeCpr } from './fake-cpr'

type Row = NonNullable<FakeCpr['accountRows']>[number]
const row = (email: string, status = 'normal', errorReason: string | null = null, accountId: string | null = 'ws-1'): Row => ({
  id: `acct_${email.split('@')[0]}`, email, status, errorReason, accountId,
})

describe('守护与固定工作空间', () => {
  let cpr: FakeCpr
  let built: BuiltApp
  let authCalls: { emails: string[]; opts: AuthOptions }[]
  let clock: Date

  const stubAuth: AuthSiteClient = {
    authorizeBatch: async (accounts, opts) => {
      authCalls.push({ emails: accounts.map((a) => a.email), opts })
      return accounts.map((a) => ({ email: a.email, status: 'success' as const, refreshToken: `rt_fake_${a.email.split('@')[0]}_0123456789` }))
    },
  }

  beforeEach(async () => {
    authCalls = []
    clock = new Date('2026-12-02T10:00:00Z')
    cpr = await startFakeCpr('KEY')
    const config: AppConfig = {
      cprUrl: cpr.url, cprAdminKey: 'KEY', toolSecret: Buffer.alloc(32, 5), toolToken: null, host: '127.0.0.1', port: 0,
      authSiteUrl: 'unused', batchSize: 10, batchTimeoutMs: 5000, headless: true, dbPath: ':memory:', publicDir: '/nonexistent',
    }
    built = await buildApp({ config, authSite: stubAuth, cpr: new CprClient(cpr.url, 'KEY', { retries: 0 }), now: () => clock })
  })
  afterEach(async () => {
    await built.app.close()
    await cpr.close()
  })

  const addLocal = (...emails: string[]) =>
    built.repo.addMany(emails.map((email) => ({ email, password: 'pw', mfaSecret: 'MFA' })))
  const enable = (mode: 'dry_run' | 'auto', extra: object = {}) => built.guard.saveSettings({ enabled: true, mode, ...extra })
  const pin = (on: boolean) => built.app.inject({ method: 'PUT', url: '/api/settings', payload: { pinWorkspace: on } })
  const decisions = (r: Awaited<ReturnType<typeof built.guard.tick>>) => Object.fromEntries(r.candidates.map((c) => [c.email, c.decision]))

  it('干跑：满足条件的账号只记录「将会重新导入」，不启动任务', async () => {
    addLocal('a@example.com')
    cpr.accountRows = [row('a@example.com', 'error', 'access_token_expired')]
    enable('dry_run')
    const r = await built.guard.tick()
    expect(decisions(r)).toEqual({ 'a@example.com': 'would_reimport' })
    expect(built.runner.currentJobId()).toBeNull()
    expect(cpr.imports).toHaveLength(0)
    expect(built.repo.listGuardEvents().map((e) => e.kind)).toContain('would_reimport')
  })

  it('检查完成日志：启动后第一次和 error 数量变化时记录，无变化不记录；摘要落库', async () => {
    const checks = () => built.repo.listGuardEvents().filter((e) => e.kind === 'check')
    cpr.accountRows = [row('a@example.com')]
    enable('dry_run')
    await built.guard.tick()
    expect(checks()).toHaveLength(1)
    expect(checks()[0].message).toContain('cpr 共 1 个账号，error 0 个')
    await built.guard.tick()
    expect(checks()).toHaveLength(1) // 无变化
    cpr.accountRows = [row('a@example.com', 'error', 'account_banned')]
    await built.guard.tick()
    expect(checks()).toHaveLength(2)
    expect(checks()[0].message).toContain('error 1 个，上一轮 0 个')
    expect(built.repo.getSetting<{ errorCount: number }>('guardLast')?.errorCount).toBe(1)
  })

  it('分类：被封只告警、无本地账号、原因不在名单、正常账号不处理', async () => {
    addLocal('banned@example.com', 'odd@example.com')
    cpr.accountRows = [
      row('banned@example.com', 'error', 'account_banned'),
      row('nolocal@example.com', 'error', 'credential_invalid'),
      row('odd@example.com', 'error', null),
      row('fine@example.com'),
    ]
    enable('dry_run')
    const r = await built.guard.tick()
    expect(decisions(r)).toEqual({
      'banned@example.com': 'alert_only', 'nolocal@example.com': 'no_local', 'odd@example.com': 'ignored_reason',
    })
    await built.guard.tick() // 同一告警 24 小时内只记一次
    expect(built.repo.listGuardEvents().filter((e) => e.kind === 'alert')).toHaveLength(1)
  })

  it('自动模式必须先开启固定工作空间，非法原因被拒绝', () => {
    expect(() => enable('auto')).toThrow(GuardSettingsError)
    expect(() => built.guard.saveSettings({ reasons: ['account_banned'] })).toThrow('不允许自动重新导入')
    expect(() => built.guard.saveSettings({ intervalMinutes: 1 })).toThrow('intervalMinutes')
  })

  it('自动模式：触发重新导入，冷却期内不重复，第 3 次后放弃', async () => {
    await pin(true)
    addLocal('a@example.com')
    cpr.accountRows = [row('a@example.com', 'error', 'credential_invalid')]
    enable('auto')

    let r = await built.guard.tick()
    expect(decisions(r)).toEqual({ 'a@example.com': 'triggered' })
    await built.runner.whenIdle()
    expect(cpr.imports).toHaveLength(1)

    r = await built.guard.tick()
    expect(decisions(r)['a@example.com']).toBe('cooldown')
    expect(cpr.imports).toHaveLength(1)

    for (const minutes of [31, 121]) {
      clock = new Date(clock.getTime() + minutes * 60_000)
      r = await built.guard.tick()
      expect(decisions(r)['a@example.com']).toBe('triggered')
      await built.runner.whenIdle()
    }
    expect(cpr.imports).toHaveLength(3)
    clock = new Date(clock.getTime() + 361 * 60_000)
    r = await built.guard.tick()
    expect(decisions(r)['a@example.com']).toBe('gave_up')
    expect(cpr.imports).toHaveLength(3)
  })

  it('账号恢复正常后清除守护状态，下次从头计数', async () => {
    await pin(true)
    addLocal('a@example.com')
    cpr.accountRows = [row('a@example.com', 'error', 'credential_invalid')]
    enable('auto')
    await built.guard.tick()
    await built.runner.whenIdle()
    expect(built.repo.getGuardState(1)?.attempts).toBe(1)
    cpr.accountRows = [row('a@example.com')]
    await built.guard.tick()
    expect(built.repo.getGuardState(1)).toBeNull()
  })

  it('每轮上限：超出的账号标记为 limit', async () => {
    await pin(true)
    addLocal('a@example.com', 'b@example.com', 'c@example.com')
    cpr.accountRows = ['a', 'b', 'c'].map((n) => row(`${n}@example.com`, 'error', 'credential_expired'))
    enable('auto', { perRoundLimit: 2 })
    const r = await built.guard.tick()
    expect(Object.values(decisions(r)).sort()).toEqual(['limit', 'triggered', 'triggered'])
    await built.runner.whenIdle()
  })

  it('有重复账号提醒的本地账号被守护暂停', async () => {
    addLocal('a@example.com')
    built.repo.setWarning(1, 'cpr 中该邮箱有 2 个账号（上游工作空间不同），请检查是否重复')
    cpr.accountRows = [row('a@example.com', 'error', 'credential_invalid')]
    enable('dry_run')
    expect(decisions(await built.guard.tick())).toEqual({ 'a@example.com': 'paused_duplicate' })
  })

  it('导入后记录上游工作空间；开启固定后重新导入把它传给授权站', async () => {
    addLocal('a@example.com', 'b@example.com')
    cpr.accountRows = [row('a@example.com', 'normal', null, 'ws-A'), row('b@example.com', 'normal', null, 'ws-B')]
    built.runner.start({})
    await built.runner.whenIdle()
    expect(built.repo.getSecrets(1)?.upstreamAccountId).toBe('ws-A')
    expect(authCalls[0].opts.workspaceId).toBeUndefined() // 首次导入没有固定

    await pin(true)
    authCalls = []
    built.runner.start({ ids: [1, 2] })
    await built.runner.whenIdle()
    // 两个账号目标空间不同，必须分两次提交
    expect(authCalls.map((c) => [c.emails, c.opts.workspaceId])).toEqual([[['a@example.com'], 'ws-A'], [['b@example.com'], 'ws-B']])
  })

  it('导入后发现 cpr 中同邮箱有多个账号：写入提醒', async () => {
    addLocal('a@example.com')
    cpr.accountRows = [row('a@example.com', 'normal', null, 'ws-1'), { ...row('a@example.com', 'normal', null, 'ws-2'), id: 'acct_other' }]
    built.runner.start({})
    await built.runner.whenIdle()
    expect(built.repo.getView(1)?.warning).toContain('2 个账号')
  })
})
