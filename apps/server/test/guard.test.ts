import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp, type BuiltApp } from '../src/app'
import { Sub2apiClient } from '../src/clients/sub2api-client'
import type { AppConfig } from '../src/config'
import { GuardService, GuardSettingsError } from '../src/services/guard'
import { stubAuthSite } from './fake-auth-site'
import { startFakeSub2api, type FakeSub2api } from './fake-sub2api'

/**
 * 守护：检查 sub2api 中 error 状态的账号，对本地有凭据的邮箱自动重新导入。
 * 错误原因由 error_message 归类（Token revoked → credential_invalid 等）。
 * @author wangzhong
 */
const REVOKED = 'Token revoked (401): Encountered invalidated oauth token'

describe('守护', () => {
  let fake: FakeSub2api
  let built: BuiltApp
  let authCalls: { emails: string[]; proxyPool: string[] }[]
  let clock: Date

  beforeEach(async () => {
    authCalls = []
    clock = new Date('2026-12-02T10:00:00Z')
    fake = await startFakeSub2api('KEY')
    const config: AppConfig = {
      sub2apiUrl: fake.url, sub2apiAdminKey: 'KEY', toolSecret: Buffer.alloc(32, 5), toolToken: null, host: '127.0.0.1', port: 0,
      authSiteUrl: 'unused', sessionSiteUrl: 'unused', batchSize: 10, batchTimeoutMs: 5000, headless: true, dbPath: ':memory:', publicDir: '/nonexistent',
    }
    built = await buildApp({
      config,
      authSite: stubAuthSite(authCalls),
      sub2api: new Sub2apiClient(fake.url, 'KEY', { retries: 0 }),
      now: () => clock,
    })
  })
  afterEach(async () => {
    await built.app.close()
    await fake.close()
  })

  const addLocal = (...emails: string[]) =>
    built.repo.addMany(emails.map((email) => ({ email, password: 'pw', mfaSecret: 'MFA' })))
  const enable = (mode: 'dry_run' | 'auto', extra: object = {}) => built.guard.saveSettings({ enabled: true, mode, ...extra })
  const decisions = (r: Awaited<ReturnType<typeof built.guard.tick>>) => Object.fromEntries(r.candidates.map((c) => [c.email, c.decision]))
  /** 放入一个出错账号；用不同的工作空间，重新导入后新建的账号不会清掉它的错误状态 */
  const broken = (email: string, message = REVOKED, workspace = 'ws_old') =>
    fake.seed(email, { status: 'error', errorMessage: message, workspace })

  it('干跑：满足条件的账号只记录「将会重新导入」，不启动任务', async () => {
    addLocal('a@example.com')
    broken('a@example.com', 'access_token_expired')
    enable('dry_run')
    const r = await built.guard.tick()
    expect(decisions(r)).toEqual({ 'a@example.com': 'would_reimport' })
    expect(r.candidates[0]).toMatchObject({ reason: 'access_token_expired', sub2apiAccountId: '1' })
    expect(built.runner.currentJobId()).toBeNull()
    expect(authCalls).toHaveLength(0)
    expect(built.repo.listGuardEvents().map((e) => e.kind)).toContain('would_reimport')
  })

  it('recoverable：只有守护尚未尝试、或任务正在运行的账号算恢复中', async () => {
    addLocal('a@example.com', 'gone@example.com', 'banned@example.com')
    broken('a@example.com')
    broken('gone@example.com')
    broken('nolocal@example.com')
    broken('banned@example.com', 'account_deactivated')
    const id = (e: string) => String(fake.accounts.find((a) => a.credentials.email === e)!.id)
    const list = () => built.guard.recoverable(fake.accounts.map((a) => ({
      id: String(a.id), email: String(a.credentials.email), status: a.status,
      errorReason: /deactivated/.test(a.error_message ?? '') ? 'account_banned' : 'credential_invalid',
    }) as never))
    expect(list().size).toBe(0) // 守护未启用
    enable('dry_run')
    expect(list().size).toBe(0) // 干跑不会恢复
    await built.guard.tick() // 记录检查时间，干跑不触发任务
    enable('auto')
    expect([...list()].sort()).toEqual([id('a@example.com'), id('gone@example.com')].sort()) // 尚未尝试
    const gone = built.repo.findByEmails(['gone@example.com']).get('gone@example.com')!
    built.repo.saveGuardState({ accountId: gone.id, attempts: 1, nextAllowedAt: '2026-12-02T10:30:00.000Z', paused: false, lastAlertReason: null })
    expect([...list()]).toEqual([id('a@example.com')]) // 已尝试过仍是 error：视为失败
    const busy = vi.spyOn(built.runner, 'currentJobId').mockReturnValue(7)
    expect([...list()].sort()).toEqual([id('a@example.com'), id('gone@example.com')].sort()) // 任务运行中
    busy.mockRestore()
    clock = new Date(clock.getTime() + 31 * 60_000)
    expect(list().size).toBe(0) // 超过 2 个检查间隔没有检查
    clock = new Date(clock.getTime() - 31 * 60_000)
    enable('auto', { dailyLimit: 1 })
    built.repo.addGuardEvent('trigger', 'x@example.com', null, '已用满每日上限')
    expect(list().size).toBe(0) // 每日上限已满
  })

  it('检查完成日志：启动后第一次和 error 数量变化时记录，无变化不记录；摘要落库', async () => {
    const checks = () => built.repo.listGuardEvents().filter((e) => e.kind === 'check')
    fake.seed('a@example.com')
    enable('dry_run')
    await built.guard.tick()
    expect(checks()).toHaveLength(1)
    expect(checks()[0].message).toContain('sub2api 共 1 个账号，error 0 个')
    await built.guard.tick()
    expect(checks()).toHaveLength(1) // 无变化
    fake.accounts[0].status = 'error'
    fake.accounts[0].error_message = 'account_deactivated'
    await built.guard.tick()
    expect(checks()).toHaveLength(2)
    expect(checks()[0].message).toContain('error 1 个，上一轮 0 个')
    expect(built.repo.getSetting<{ errorCount: number }>('guardLast')?.errorCount).toBe(1)
  })

  it('分类：被封只告警、无本地账号、原因不在名单、正常账号不处理', async () => {
    addLocal('banned@example.com', 'odd@example.com')
    broken('banned@example.com', 'account_deactivated: banned')
    broken('nolocal@example.com')
    broken('odd@example.com', 'upstream timeout')
    fake.seed('fine@example.com')
    enable('dry_run')
    const r = await built.guard.tick()
    expect(decisions(r)).toEqual({
      'banned@example.com': 'alert_only', 'nolocal@example.com': 'no_local', 'odd@example.com': 'ignored_reason',
    })
    await built.guard.tick() // 同一告警 24 小时内只记一次
    expect(built.repo.listGuardEvents().filter((e) => e.kind === 'alert')).toHaveLength(1)
  })

  it('同邮箱多个 error 账号（多个工作空间）合并为一个候选', async () => {
    addLocal('a@example.com')
    broken('a@example.com', REVOKED, 'ws_1')
    broken('a@example.com', REVOKED, 'ws_2')
    enable('dry_run')
    const r = await built.guard.tick()
    expect(r.errorCount).toBe(1)
    expect(r.checked).toBe(2)
    expect(r.candidates).toHaveLength(1)
  })

  it('自动模式无需任何前置开关；非法原因与间隔被拒绝', () => {
    expect(() => enable('auto')).not.toThrow()
    expect(() => built.guard.saveSettings({ reasons: ['account_banned'] })).toThrow(GuardSettingsError)
    expect(() => built.guard.saveSettings({ reasons: ['account_banned'] })).toThrow('不允许自动重新导入')
    expect(() => built.guard.saveSettings({ intervalMinutes: 0 })).toThrow('intervalMinutes')
    expect(() => built.guard.saveSettings({ intervalMinutes: 1 })).not.toThrow()
  })

  it('自动模式：触发重新导入，冷却期内不重复，第 3 次后放弃', async () => {
    addLocal('a@example.com')
    broken('a@example.com')
    enable('auto')

    let r = await built.guard.tick()
    expect(decisions(r)).toEqual({ 'a@example.com': 'triggered' })
    await built.runner.whenIdle()
    expect(authCalls).toHaveLength(1)
    expect(built.repo.getView(1)).toMatchObject({ status: 'imported' })

    r = await built.guard.tick()
    expect(decisions(r)['a@example.com']).toBe('cooldown')
    expect(authCalls).toHaveLength(1)

    for (const minutes of [31, 121]) {
      clock = new Date(clock.getTime() + minutes * 60_000)
      r = await built.guard.tick()
      expect(decisions(r)['a@example.com']).toBe('triggered')
      await built.runner.whenIdle()
    }
    expect(authCalls).toHaveLength(3)
    clock = new Date(clock.getTime() + 361 * 60_000)
    r = await built.guard.tick()
    expect(decisions(r)['a@example.com']).toBe('gave_up')
    expect(authCalls).toHaveLength(3)
  })

  it('重新导入同一工作空间的 error 账号：更新凭据后恢复 active，下一轮检查不再报错', async () => {
    addLocal('a@example.com')
    const acc = broken('a@example.com', REVOKED, 'ws_p_a') // 与授权桩返回的个人空间一致
    enable('auto')
    await built.guard.tick()
    await built.runner.whenIdle()
    expect(acc).toMatchObject({ status: 'active', error_message: '' })
    expect(fake.accounts).toHaveLength(1)
    const r = await built.guard.tick()
    expect(r.errorCount).toBe(0)
    expect(built.repo.getGuardState(1)).toBeNull() // 已恢复，守护状态被清除
  })

  it('账号恢复正常后清除守护状态，下次从头计数', async () => {
    addLocal('a@example.com')
    const acc = broken('a@example.com')
    enable('auto')
    await built.guard.tick()
    await built.runner.whenIdle()
    expect(built.repo.getGuardState(1)?.attempts).toBe(1)
    acc.status = 'active'
    await built.guard.tick()
    expect(built.repo.getGuardState(1)).toBeNull()
  })

  it('每轮上限：超出的邮箱标记为 limit', async () => {
    addLocal('a@example.com', 'b@example.com', 'c@example.com')
    for (const n of ['a', 'b', 'c']) broken(`${n}@example.com`)
    enable('auto', { perRoundLimit: 2 })
    const r = await built.guard.tick()
    expect(Object.values(decisions(r)).sort()).toEqual(['limit', 'triggered', 'triggered'])
    await built.runner.whenIdle()
  })

  it('重新导入失败（登录代理不可用）：记录 reimport_failed', async () => {
    addLocal('a@example.com')
    broken('a@example.com')
    fake.proxies = fake.proxies.filter((p) => !p.name.startsWith('ws_'))
    enable('auto')
    await built.guard.tick()
    await built.runner.whenIdle()
    expect(built.repo.getView(1)).toMatchObject({ status: 'auth_failed' })
    expect(built.repo.listGuardEvents().map((e) => e.kind)).toContain('reimport_failed')
  })

  it('连续 3 次整批失败：记录告警并通知，守护保持开启，6 小时内不重复通知', async () => {
    addLocal('a@example.com')
    enable('auto')
    const notify = vi.fn(async (_text: string, _id: string) => {})
    const guard = new GuardService(built.repo, new Sub2apiClient(fake.url, 'KEY', { retries: 0 }), built.runner, () => clock, notify)
    const failedJob = () => (guard as any).afterJob([{ email: 'a@example.com', reason: 'credential_invalid', localAccountId: 1 }])
    for (let i = 0; i < 6; i++) failedJob()
    expect(built.guard.getSettings().enabled).toBe(true)
    expect(built.repo.listGuardEvents().filter((e) => e.kind === 'repeated_failure')).toHaveLength(2)
    expect(built.repo.listGuardEvents().map((e) => e.kind)).not.toContain('auto_disabled')
    expect(notify).toHaveBeenCalledTimes(1)
    clock = new Date(clock.getTime() + 7 * 3_600_000)
    for (let i = 0; i < 3; i++) failedJob()
    expect(notify).toHaveBeenCalledTimes(2)
  })

  it('任务运行中：本轮跳过并记录 busy', async () => {
    addLocal('a@example.com', 'b@example.com')
    broken('a@example.com')
    enable('auto')
    built.runner.start({ ids: [2] }) // 占用运行器
    const r = await built.guard.tick()
    expect(r.skippedReason).toContain('已有任务在运行')
    expect(decisions(r)['a@example.com']).toBe('limit')
    await built.runner.whenIdle()
  })
})
