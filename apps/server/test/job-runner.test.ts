import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PlaywrightAuthSiteClient } from '../src/clients/auth-site-client'
import { CprClient } from '../src/clients/cpr-client'
import { FieldCrypto } from '../src/db/crypto'
import { Repository } from '../src/db/repository'
import { ImportSettingsService } from '../src/services/import-settings'
import { JobAlreadyRunningError, JobRunner, NothingToRunError, type JobEvent } from '../src/services/job-runner'
import { startFakeAuthSite, type FakeSite } from './fake-auth-site'
import { startFakeCpr, type FakeCpr } from './fake-cpr'

describe('JobRunner 端到端（授权站桩 + cpr 桩 + 真实 Chromium）', () => {
  let site: FakeSite
  let cpr: FakeCpr
  let repo: Repository
  let runner: JobRunner
  let settings: ImportSettingsService
  let events: JobEvent[]

  beforeEach(async () => {
    site = await startFakeAuthSite()
    cpr = await startFakeCpr('KEY')
    repo = new Repository(':memory:', new FieldCrypto(Buffer.alloc(32, 9)))
    const cprClient = new CprClient(cpr.url, 'KEY', { retries: 0, backoffMs: 1 })
    settings = new ImportSettingsService(repo, cprClient)
    runner = new JobRunner(
      repo,
      cprClient,
      new PlaywrightAuthSiteClient(site.url, true),
      { batchSize: 2, batchTimeoutMs: 30_000 },
      settings,
    )
    events = []
    runner.on('event', (e: JobEvent) => events.push(e))
  })
  afterEach(async () => {
    await site.close()
    await cpr.close()
    repo.close()
  })

  const add = (...emails: string[]) =>
    repo.addMany(emails.map((email) => ({ email, password: `pw-${email}`, mfaSecret: 'MFASECRET' })))

  const statusOf = (email: string) => repo.list({ search: email }).items[0]

  it('成功账号导入 cpr 并清除 RT，失败账号保留原因；分批执行', async () => {
    add('alice@example.com', 'fail-bob@example.com', 'carol@example.com')
    const jobId = runner.start({})
    await runner.whenIdle()

    expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported', hasRt: false, cprAccountId: 'acct_1' })
    expect(statusOf('carol@example.com')).toMatchObject({ status: 'imported', hasRt: false })
    const bob = statusOf('fail-bob@example.com')
    expect(bob).toMatchObject({ status: 'auth_failed', error: '密码错误', attempts: 1 })
    expect(cpr.imports).toHaveLength(2)

    const job = repo.getJob(jobId)!
    expect(job.status).toBe('finished')
    expect(job.items.map((i) => i.status).sort()).toEqual(['auth_failed', 'imported', 'imported'])
    expect(events.at(-1)).toMatchObject({ type: 'done', status: 'finished' })
    // 事件和日志中不得出现 RT、密码
    expect(JSON.stringify(events)).not.toMatch(/rt_fake|pw-/)
  })

  it('cpr 明确拒绝时置 import_failed 并保留 RT；再次运行只重试导入', async () => {
    add('alice@example.com')
    cpr.nextImport = 'reject'
    runner.start({})
    await runner.whenIdle()
    expect(statusOf('alice@example.com')).toMatchObject({ status: 'import_failed', hasRt: true })

    site.submitted.length = 0
    runner.start({})
    await runner.whenIdle()
    expect(site.submitted).toEqual([]) // 没有再次授权
    expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported', hasRt: false })
  })

  it('导入结果未知时先核对目录：已存在则置 imported', async () => {
    add('alice@example.com')
    cpr.nextImport = 'unknown'
    cpr.registerOnUnknown = true
    runner.start({})
    await runner.whenIdle()
    expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported', cprAccountId: 'acct_1' })
    expect(cpr.imports).toHaveLength(1)
  })

  it('导入结果未知且目录中没有时置 import_unknown，重试后成功', async () => {
    add('alice@example.com')
    cpr.nextImport = 'unknown'
    runner.start({})
    await runner.whenIdle()
    expect(statusOf('alice@example.com')).toMatchObject({ status: 'import_unknown', hasRt: true })
    runner.start({})
    await runner.whenIdle()
    expect(statusOf('alice@example.com').status).toBe('imported')
  })

  it('默认配置不传 settings 与 outboundProxyId', async () => {
    add('alice@example.com')
    runner.start({})
    await runner.whenIdle()
    expect(cpr.importBodies[0]).not.toHaveProperty('settings')
    expect(cpr.importBodies[0]).not.toHaveProperty('outboundProxyId')
  })

  it('配置分组与最少使用代理：请求带上 settings 和绑定账号数最少的启用代理', async () => {
    const logs: string[] = []
    runner.on('event', (e: JobEvent) => e.type === 'log' && logs.push(e.message))
    await settings.save({ groupIds: ['grp_ok'], weight: 5, proxyMode: 'least_used' })
    add('alice@example.com', 'carol@example.com')
    runner.start({})
    await runner.whenIdle()
    expect(logs.join('\n')).toContain('b（10.0.0.2:8002，最少使用')
    expect(cpr.importBodies[0]).toMatchObject({
      settings: { enabled: true, concurrencyLimit: null, weight: 5, groupIds: ['grp_ok'] },
      outboundProxyId: 'proxy_b', // b 绑定 1 个，少于 a 的 3 个；c 已停用
    })
    // 第二个账号时 b 已有 2 个，仍少于 a 的 3 个
    expect(cpr.importBodies[1]).toMatchObject({ outboundProxyId: 'proxy_b' })
  })

  it('轮换模式在所选代理间按顺序循环，并跨运行保持游标', async () => {
    await settings.save({ proxyMode: 'rotate', proxyIds: ['proxy_a', 'proxy_b'] })
    add('alice@example.com', 'carol@example.com')
    runner.start({})
    await runner.whenIdle()
    add('dave@example.com')
    runner.start({})
    await runner.whenIdle()
    expect(cpr.importBodies.map((b) => b.outboundProxyId)).toEqual(['proxy_a', 'proxy_b', 'proxy_a'])
  })

  it('固定代理模式；没有可用代理时导入失败并给出原因', async () => {
    await settings.save({ proxyMode: 'fixed', proxyIds: ['proxy_a'] })
    add('alice@example.com')
    runner.start({})
    await runner.whenIdle()
    expect(cpr.importBodies[0]).toMatchObject({ outboundProxyId: 'proxy_a' })

    cpr.proxies.forEach((p) => (p.enabled = false))
    await settings.save({ proxyMode: 'least_used' })
    add('carol@example.com')
    runner.start({})
    await runner.whenIdle()
    expect(statusOf('carol@example.com')).toMatchObject({ status: 'import_failed' })
    expect(statusOf('carol@example.com').error).toContain('没有可用的启用代理')
  })

  describe('复用已有出口代理', () => {
    const seed = (proxyId: string | null, plan = 'Free') =>
      cpr.directory.push({ id: 'acct_old', email: 'alice@example.com', accountId: 'ws_old', planTypeDisplay: plan, status: 'normal', outboundProxyId: proxyId })

    it('cpr 已有账号绑定了启用的代理：复用，且不推进轮换游标', async () => {
      await settings.save({ proxyMode: 'rotate', proxyIds: ['proxy_a', 'proxy_b'] })
      seed('proxy_b')
      add('alice@example.com', 'carol@example.com')
      runner.start({})
      await runner.whenIdle()
      expect(cpr.importBodies.map((b) => b.outboundProxyId)).toEqual(['proxy_b', 'proxy_a']) // carol 仍从游标 0 开始
    })

    it('代理策略为「不指定」时也复用', async () => {
      seed('proxy_a')
      add('alice@example.com')
      runner.start({})
      await runner.whenIdle()
      expect(cpr.importBodies[0]).toMatchObject({ outboundProxyId: 'proxy_a' })
    })

    it('已有代理已停用：改按策略选择', async () => {
      await settings.save({ proxyMode: 'fixed', proxyIds: ['proxy_a'] })
      seed('proxy_c') // proxy_c 已停用
      add('alice@example.com')
      runner.start({})
      await runner.whenIdle()
      expect(cpr.importBodies[0]).toMatchObject({ outboundProxyId: 'proxy_a' })
    })

    it('没有已有账号，或开关关闭：按策略选择', async () => {
      await settings.save({ proxyMode: 'fixed', proxyIds: ['proxy_a'], reuseProxy: false })
      seed('proxy_b')
      add('alice@example.com')
      runner.start({})
      await runner.whenIdle()
      expect(cpr.importBodies[0]).toMatchObject({ outboundProxyId: 'proxy_a' })
    })

    it('同邮箱有多条：优先取非 free 账号的代理', async () => {
      seed('proxy_a', 'Free')
      cpr.directory.push({ id: 'acct_team', email: 'alice@example.com', accountId: 'ws_team', planTypeDisplay: 'Team', status: 'normal', outboundProxyId: 'proxy_b' })
      add('alice@example.com')
      runner.start({})
      await runner.whenIdle()
      expect(cpr.importBodies[0]).toMatchObject({ outboundProxyId: 'proxy_b' })
    })
  })

  describe('固定工作空间', () => {
    const calls: (string | undefined)[] = []
    let pinRunner: JobRunner
    beforeEach(async () => {
      calls.length = 0
      const cprClient = new CprClient(cpr.url, 'KEY', { retries: 0, backoffMs: 1 })
      pinRunner = new JobRunner(
        repo,
        cprClient,
        {
          authorizeBatch: async (accounts, opts) => {
            calls.push(opts.workspaceId)
            return accounts.map((a) => ({ email: a.email, status: 'success' as const, refreshToken: `rt_fake_${a.email.split('@')[0]}_0123456789` }))
          },
        },
        { batchSize: 2, batchTimeoutMs: 30_000 },
        settings,
      )
      await settings.save({ pinWorkspace: true })
    })
    const seed = (plan: string) => {
      add('alice@example.com')
      const id = repo.list({ search: 'alice' }).items[0].id
      repo.setUpstream(id, 'ws_old')
      cpr.directory.push({ id: 'acct_old', email: 'alice@example.com', accountId: 'ws_old', planTypeDisplay: plan, status: 'normal' })
    }

    it('记录的空间在 cpr 中是 Team：继续固定', async () => {
      seed('Team')
      pinRunner.start({})
      await pinRunner.whenIdle()
      expect(calls).toEqual(['ws_old'])
    })

    it('记录的空间在 cpr 中是 free：本次不固定，让授权站重新选空间', async () => {
      seed('Free')
      pinRunner.start({})
      await pinRunner.whenIdle()
      expect(calls).toEqual([undefined])
    })

    it('新导入的 free 账号不记录上游空间', async () => {
      add('alice@example.com')
      cpr.nextPlan = 'Free'
      cpr.nextUpstream = 'ws_free'
      pinRunner.start({})
      await pinRunner.whenIdle()
      expect(statusOf('alice@example.com').upstreamAccountId).toBeNull()
    })
  })

  describe('清理 free 账号', () => {
    const seedFree = (email: string) =>
      cpr.directory.push({ id: 'acct_old', email, accountId: 'ws_free', planTypeDisplay: 'Free', status: 'normal' })

    it('开关默认关闭：不删除，只提示同邮箱重复', async () => {
      seedFree('alice@example.com')
      add('alice@example.com')
      runner.start({})
      await runner.whenIdle()
      expect(cpr.deleted).toEqual([])
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported' })
      expect(statusOf('alice@example.com').warning).toContain('2 个账号')
    })

    it('新账号是 Team：删除同邮箱的 free 账号，不再有重复提示', async () => {
      await settings.save({ cleanupFree: true })
      seedFree('alice@example.com')
      seedFree('other@example.com') // 其他邮箱的 free 账号不受影响
      add('alice@example.com')
      runner.start({})
      await runner.whenIdle()
      expect(cpr.deleted).toEqual(['acct_old'])
      expect(cpr.directory.map((d) => d.email).sort()).toEqual(['alice@example.com', 'other@example.com'])
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported', warning: null, upstreamAccountId: 'ws_team' })
    })

    it('新账号是 free：从 cpr 删除它，本地记为 free_only 且不记录上游空间', async () => {
      await settings.save({ cleanupFree: true })
      cpr.nextPlan = 'Free'
      cpr.nextUpstream = 'ws_free'
      add('alice@example.com')
      runner.start({})
      await runner.whenIdle()
      expect(cpr.directory).toEqual([])
      expect(statusOf('alice@example.com')).toMatchObject({
        status: 'free_only', hasRt: false, cprAccountId: null, upstreamAccountId: null,
      })
      expect(repo.getJob(1)!.items[0].status).toBe('free_only')
      expect(events.some((e) => e.type === 'item' && e.status === 'free_only')).toBe(true)
    })

    it('删除失败：保持 imported，保留重复提示', async () => {
      await settings.save({ cleanupFree: true })
      cpr.failDelete = true
      seedFree('alice@example.com')
      add('alice@example.com')
      runner.start({})
      await runner.whenIdle()
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported' })
      expect(statusOf('alice@example.com').warning).toContain('2 个账号')
    })

    it('无法确定新账号是哪一条时不删除', async () => {
      await settings.save({ cleanupFree: true })
      seedFree('alice@example.com')
      cpr.nextPlan = 'Free'
      cpr.nextImport = 'unknown'
      cpr.registerOnUnknown = true
      add('alice@example.com')
      runner.start({}) // unknown 后按邮箱找到的是 acct_old，目录里同邮箱有 2 条，无法判断哪条是新账号
      await runner.whenIdle()
      expect(cpr.deleted).toEqual([])
    })
  })

  it('同一时刻只允许一个任务；没有可运行账号时报错', async () => {
    expect(() => runner.start({})).toThrow(NothingToRunError)
    add('alice@example.com')
    runner.start({})
    expect(() => runner.start({})).toThrow(JobAlreadyRunningError)
    await runner.whenIdle()
  })
})
