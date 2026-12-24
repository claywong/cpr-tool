import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlaywrightAuthSiteClient, type AuthSiteClient } from '../src/clients/auth-site-client'
import { Sub2apiClient } from '../src/clients/sub2api-client'
import { FieldCrypto } from '../src/db/crypto'
import { Repository } from '../src/db/repository'
import { ImportSettingsService } from '../src/services/import-settings'
import { JobAlreadyRunningError, JobRunner, NothingToRunError, type JobEvent } from '../src/services/job-runner'
import { startFakeAuthSite, stubAuthSite, type FakeSite } from './fake-auth-site'
import { startFakeSub2api, type FakeSub2api } from './fake-sub2api'

/**
 * JobRunner：授权（ws_ 代理池）→ 导入 sub2api（新建 / 更新 / 代理复用 / 清理 free）。
 * 端到端用例走真实 Chromium + 转换站桩；其余用授权桩以提速。
 * @author wangzhong
 */
describe('JobRunner', () => {
  let fake: FakeSub2api
  let repo: Repository
  let client: Sub2apiClient
  let settings: ImportSettingsService
  let events: JobEvent[]
  let authCalls: { emails: string[]; proxyPool: string[] }[]

  const makeRunner = (auth: AuthSiteClient, batchSize = 2) =>
    new JobRunner(repo, client, auth, { batchSize, batchTimeoutMs: 30_000 }, settings)
  let runner: JobRunner

  beforeEach(async () => {
    fake = await startFakeSub2api('KEY')
    repo = new Repository(':memory:', new FieldCrypto(Buffer.alloc(32, 9)))
    client = new Sub2apiClient(fake.url, 'KEY', { retries: 0, backoffMs: 1 })
    settings = new ImportSettingsService(repo, client)
    authCalls = []
    runner = makeRunner(stubAuthSite(authCalls))
    events = []
    runner.on('event', (e: JobEvent) => events.push(e))
  })
  afterEach(async () => {
    await fake.close()
    repo.close()
  })

  const add = (...emails: string[]) =>
    repo.addMany(emails.map((email) => ({ email, password: `pw-${email}`, mfaSecret: 'MFASECRET' })))
  const statusOf = (email: string) => repo.list({ search: email }).items[0]
  const run = async (opts = {}) => {
    const id = runner.start(opts)
    await runner.whenIdle()
    return id
  }
  const proxyOf = (email: string) => fake.accounts.filter((a) => a.name === email).map((a) => a.proxy_id)

  describe('端到端（真实 Chromium + 转换站桩）', () => {
    let site: FakeSite
    beforeEach(async () => {
      site = await startFakeAuthSite()
      runner = makeRunner(new PlaywrightAuthSiteClient(site.url, true))
      runner.on('event', (e: JobEvent) => events.push(e))
    })
    afterEach(async () => {
      await site.close()
    })

    it('分批授权：登录代理池取自启用的 ws_ 代理；成功账号按工作空间导入，失败账号保留原因；不泄露密码与代理密码', async () => {
      add('alice@example.com', 'fail-bob@example.com', 'multi-carol@example.com')
      const jobId = await run()

      // 登录代理池：只含启用的 ws_ 代理，每批都拉取
      expect(site.pools).toHaveLength(2)
      for (const pool of site.pools) {
        expect(pool.split('\n')).toEqual(['socks5://wsuser1:wspass1@192.0.2.1:1080', 'socks5://wsuser2:wspass2@192.0.2.2:1081'])
      }
      expect(site.modes).toEqual(['pool', 'pool'])

      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported', hasRt: false })
      expect(statusOf('alice@example.com').sub2apiAccountIds?.split(',')).toHaveLength(1)
      expect(statusOf('multi-carol@example.com').sub2apiAccountIds?.split(',')).toHaveLength(2) // 个人 + Business
      expect(statusOf('fail-bob@example.com')).toMatchObject({ status: 'auth_failed', error: '密码错误', attempts: 1 })
      expect(fake.accounts.map((a) => a.credentials.chatgpt_account_id).sort()).toEqual(['ws_b_multi-carol', 'ws_p_alice', 'ws_p_multi-carol'])

      const job = repo.getJob(jobId)!
      expect(job.status).toBe('finished')
      expect(job.items.map((i) => i.status).sort()).toEqual(['auth_failed', 'imported', 'imported'])
      expect(events.at(-1)).toMatchObject({ type: 'done', status: 'finished' })
      expect(events.some((e) => e.type === 'log' && e.message.startsWith('alice@example.com：'))).toBe(true)
      // 事件、日志、数据库字段里都不得出现密码、令牌、代理密码
      const dump = JSON.stringify([events, repo.getJob(jobId), repo.list({}).items])
      expect(dump).not.toMatch(/rt_fake|pw-|wspass|wsuser|MFASECRET/)
    })
  })

  describe('导入后触发降智检测', () => {
    const quality = { quality: { expected_answer: 'x' } }
    const runnerWith = (qualityWaitMs?: number) => {
      runner = new JobRunner(repo, client, stubAuthSite(authCalls), { batchSize: 2, batchTimeoutMs: 30_000, qualityWaitMs, qualityPollMs: 10 }, settings)
      runner.on('event', (e: JobEvent) => events.push(e))
    }
    const accountId = (email: string) => Number(statusOf(email).sub2apiAccountIds?.split(',')[0])

    it('计划稍后出现：等到计划后只触发一次', async () => {
      runnerWith(1000)
      add('alice@example.com')
      await run()
      const id = accountId('alice@example.com')
      fake.qualityPlans.push({ id: 71, account_id: id, enabled: true, pelican_config: quality })
      await runner.whenQualityIdle()
      expect(fake.qualityRuns).toEqual([71])
      expect(events.some((e) => e.type === 'log' && e.message.includes('已触发降智检测'))).toBe(true)
    })

    it('超时仍没有计划：不触发，导入结果不变', async () => {
      runnerWith(50)
      add('alice@example.com')
      await run()
      await runner.whenQualityIdle()
      expect(fake.qualityRuns).toEqual([])
      expect(statusOf('alice@example.com').status).toBe('imported')
      expect(events.some((e) => e.type === 'log' && e.message.includes('没有质量计划'))).toBe(true)
    })

    it('只触发该账号自己的启用计划', async () => {
      runnerWith(1000)
      fake.qualityPlans.push(
        { id: 80, account_id: 999, enabled: true, pelican_config: quality },
        { id: 81, account_id: 1, enabled: false, pelican_config: quality },
      )
      add('alice@example.com')
      await run()
      const id = accountId('alice@example.com')
      fake.qualityPlans.push({ id: 82, account_id: id, enabled: true, pelican_config: quality })
      await runner.whenQualityIdle()
      expect(fake.qualityRuns).toEqual([82])
    })

    it('qualityWaitMs 未配置时不触发', async () => {
      runnerWith(undefined)
      add('alice@example.com')
      await run()
      fake.qualityPlans.push({ id: 71, account_id: accountId('alice@example.com'), enabled: true, pelican_config: quality })
      await runner.whenQualityIdle()
      expect(fake.qualityRuns).toEqual([])
    })
  })

  describe('导入失败与重试', () => {
    it('sub2api 明确拒绝时置 import_failed 并保留暂存结果；再次运行只重试导入，不重复授权', async () => {
      add('alice@example.com')
      fake.nextImport = 'reject'
      await run()
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'import_failed', hasRt: true })
      expect(statusOf('alice@example.com').error).toContain('请求参数不合法')

      authCalls.length = 0
      await run()
      expect(authCalls).toEqual([]) // 没有再次授权
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported', hasRt: false })
      expect(fake.accounts).toHaveLength(1)
    })

    const flaky = (message: string, failures = 1) => {
      const real = stubAuthSite(authCalls)
      let left = failures
      return {
        authorizeBatch: async (accounts, opts) =>
          left-- > 0
            ? accounts.map((a) => ({ email: a.email, status: 'failed' as const, errorMessage: message }))
            : real.authorizeBatch(accounts, opts),
      } as AuthSiteClient
    }
    const retrying = (auth: AuthSiteClient) =>
      new JobRunner(repo, client, auth, { batchSize: 2, batchTimeoutMs: 30_000, retryDelayMs: 0 }, settings)

    it('授权遇到临时性失败：同一任务内自动重试一次，成功则导入', async () => {
      add('alice@example.com')
      runner = retrying(flaky('授权超时或站点没有返回该账号的结果'))
      await run()
      expect(authCalls).toHaveLength(1) // 第一次失败，第二次才进入真实桩
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported', attempts: 2 })
    })

    it('临时性失败重试一次后仍失败：保留失败状态，不无限重试', async () => {
      add('alice@example.com')
      runner = retrying(flaky('授权超时或站点没有返回该账号的结果', 5))
      await run()
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'auth_failed', attempts: 2 })
    })

    it('需要邮箱验证码：重新授权重试一次', async () => {
      add('alice@example.com')
      runner = retrying(flaky('该账号需要邮箱验证码，无法自动完成'))
      await run()
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported', attempts: 2 })
    })

    it('只有 free 空间：重新授权重试一次，仍是 free 则保持 free_only', async () => {
      await settings.save({ cleanupFree: true })
      add('free-alice@example.com')
      runner = retrying(stubAuthSite(authCalls))
      await run()
      expect(authCalls).toHaveLength(2)
      expect(statusOf('free-alice@example.com')).toMatchObject({ status: 'free_only', attempts: 2 })
    })

    it('采购账号工作空间不唯一：清掉暂存结果重新授权，第二次唯一则导入', async () => {
      add('multi-carol@example.com')
      const real = stubAuthSite(authCalls)
      let first = true
      runner = retrying({
        authorizeBatch: async (accounts, opts) => {
          const rs = await real.authorizeBatch(accounts, opts)
          if (!first) return rs
          first = false
          return rs.map((r) => ({ ...r, accounts: r.accounts?.map((a) => ({ ...a, credentials: { ...a.credentials, plan_type: 'team' } })) }))
        },
      } as AuthSiteClient)
      await run({ purchaseGroup: '2' })
      expect(authCalls).toHaveLength(2)
      expect(statusOf('multi-carol@example.com')).toMatchObject({ status: 'imported', attempts: 2 })
    })

    it('采购账号导入到订单分组加导入设置里的分组，重复的只传一次', async () => {
      await settings.save({ groupIds: ['2', '7'] })
      add('multi-grace@example.com')
      runner = retrying(stubAuthSite(authCalls))
      const spy = vi.spyOn(Sub2apiClient.prototype, 'importAccounts')
      await run({ purchaseGroup: '2' })
      expect(spy.mock.calls.at(-1)?.[1]?.groupIds).toEqual(['2', '7'])
      spy.mockRestore()
    })

    it('采购账号的 Business 空间套餐为 self_serve_business_prolite 时，按 Team 类空间导入，不重试', async () => {
      add('multi-dave@example.com')
      const real = stubAuthSite(authCalls)
      runner = retrying({
        authorizeBatch: async (accounts, opts) => {
          const rs = await real.authorizeBatch(accounts, opts)
          return rs.map((r) => ({
            ...r,
            accounts: r.accounts?.map((a) => ({
              ...a,
              credentials: { ...a.credentials, plan_type: a.credentials.plan_type === 'team' ? 'self_serve_business_prolite' : 'free' },
            })),
          }))
        },
      } as AuthSiteClient)
      await run({ purchaseGroup: '2' })
      expect(authCalls).toHaveLength(1)
      expect(statusOf('multi-dave@example.com')).toMatchObject({ status: 'imported', attempts: 1 })
      expect(fake.accounts.map((a) => a.credentials.plan_type)).toEqual(['self_serve_business_prolite'])
    })

    it('采购账号只有 plus 或 pro 付费空间时也导入；同时有 plus 和 Team 时取 Team', async () => {
      add('multi-erin@example.com')
      add('multi-frank@example.com')
      const real = stubAuthSite(authCalls)
      runner = retrying({
        authorizeBatch: async (accounts, opts) => {
          const rs = await real.authorizeBatch(accounts, opts)
          return rs.map((r) => ({
            ...r,
            accounts: r.accounts?.map((a) => ({
              ...a,
              credentials: {
                ...a.credentials,
                // erin：plus 加 free；frank：plus 加 Business
                plan_type: r.email?.includes('erin') ? (a.credentials.plan_type === 'team' ? 'free' : 'pro') : a.credentials.plan_type,
              },
            })),
          }))
        },
      } as AuthSiteClient)
      await run({ purchaseGroup: '2' })
      expect(statusOf('multi-erin@example.com')).toMatchObject({ status: 'imported', attempts: 1 })
      expect(statusOf('multi-frank@example.com')).toMatchObject({ status: 'imported', attempts: 1 })
      expect(fake.accounts.map((a) => a.credentials.plan_type).sort()).toEqual(['pro', 'team'])
    })

    it('账号被拒绝等不在重试范围的失败（密码错误）只尝试一次', async () => {
      add('alice@example.com')
      runner = retrying(flaky('密码错误', 5))
      await run()
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'auth_failed', attempts: 1 })
    })

    it('部分账号被拒绝（account_failed > 0）：import_failed 并带原因', async () => {
      add('alice@example.com')
      fake.nextImport = 'partial'
      await run()
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'import_failed' })
      expect(statusOf('alice@example.com').error).toContain('凭据格式不合法')
    })

    it('结果未知（连接断开）：账号已建则置 imported，不重复导入', async () => {
      add('alice@example.com')
      fake.nextImport = 'unknown'
      fake.registerOnUnknown = true
      await run()
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported' })
      expect(fake.accounts).toHaveLength(1)
      expect(fake.importBodies).toHaveLength(1)
    })

    it('结果未知且 sub2api 里没有新账号：置 import_unknown，重试后成功', async () => {
      add('alice@example.com')
      fake.nextImport = 'unknown'
      await run()
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'import_unknown', hasRt: true })
      await run()
      expect(statusOf('alice@example.com').status).toBe('imported')
      expect(fake.accounts).toHaveLength(1)
    })
  })

  describe('登录代理池', () => {
    it('sub2api 里没有启用的 ws_ 代理：整批授权失败，不退回默认出口，也不调用转换站', async () => {
      fake.proxies = fake.proxies.filter((p) => !p.name.startsWith('ws_'))
      add('alice@example.com', 'carol@example.com')
      await run()
      expect(authCalls).toEqual([])
      for (const email of ['alice@example.com', 'carol@example.com']) {
        expect(statusOf(email)).toMatchObject({ status: 'auth_failed' })
        expect(statusOf(email).error).toContain('ws_')
      }
    })

    it('ws_ 代理全部停用时同样整批失败', async () => {
      fake.proxies.filter((p) => p.name.startsWith('ws_')).forEach((p) => (p.status = 'inactive'))
      add('alice@example.com')
      await run()
      expect(statusOf('alice@example.com').status).toBe('auth_failed')
    })

    it('每批传给转换站的代理池只含启用的 ws_ 代理', async () => {
      add('alice@example.com')
      await run()
      expect(authCalls[0].proxyPool).toEqual(['socks5://wsuser1:wspass1@192.0.2.1:1080', 'socks5://wsuser2:wspass2@192.0.2.2:1081'])
      expect(events.some((e) => e.type === 'log' && e.message.includes('ws_us1、ws_us2'))).toBe(true)
      expect(JSON.stringify(events)).not.toMatch(/wspass|wsuser/)
    })
  })

  describe('导入配置', () => {
    it('默认配置：不加分组、不绑定代理、不调用批量设置代理（同步模型的批量更新除外）', async () => {
      add('alice@example.com')
      await run()
      expect(fake.importBodies[0]).toMatchObject({ group_ids: [] })
      expect(proxyOf('alice@example.com')).toEqual([null])
      expect(fake.bulkUpdates.filter((b) => b.proxy_id !== undefined)).toEqual([])
    })

    it('分组、并发、优先级与最少使用代理：请求带上它们，账号绑定绑定数最少的启用代理', async () => {
      const logs: string[] = []
      runner.on('event', (e: JobEvent) => e.type === 'log' && logs.push(e.message))
      await settings.save({ groupIds: ['2'], concurrencyLimit: 9, priority: 7, proxyMode: 'least_used' })
      add('alice@example.com', 'carol@example.com')
      await run()
      expect(logs.join('\n')).toContain('b（10.0.0.2:8002，最少使用')
      expect(fake.importBodies[0]).toMatchObject({ group_ids: [2] })
      const sent = (fake.importBodies[0].data as { accounts: { concurrency: number; priority: number }[] }).accounts[0]
      expect(sent).toMatchObject({ concurrency: 9, priority: 7 })
      // b 绑定 1 个，少于 a 的 3 个；c 已停用。第二个账号时 b 已有 2 个，仍少于 3 个
      expect(proxyOf('alice@example.com')).toEqual([2])
      expect(proxyOf('carol@example.com')).toEqual([2])
    })

    it('并发和优先级为 null 时沿用转换站导出的值', async () => {
      add('alice@example.com')
      await run()
      const sent = (fake.importBodies[0].data as { accounts: { concurrency: number; priority: number }[] }).accounts[0]
      expect(sent).toMatchObject({ concurrency: 50, priority: 1 })
    })

    it('轮换模式在所选代理间按顺序循环，并跨运行保持游标', async () => {
      await settings.save({ proxyMode: 'rotate', proxyIds: ['1', '2'] })
      add('alice@example.com', 'carol@example.com')
      await run()
      add('dave@example.com')
      await run()
      expect(fake.accounts.map((a) => a.proxy_id)).toEqual([1, 2, 1])
    })

    it('按请求分散：每个新账号随机 3 个代理（含已绑定的），登记凭证运营之后才写入，每个账号独立随机', async () => {
      for (const id of [4, 5, 6])
        fake.proxies.push({ id, name: 'p' + id, protocol: 'http', host: '10.0.0.' + id, port: 8000 + id, status: 'active', extraCount: 9 })
      const pool = ['1', '2', '4', '5', '6']
      await settings.save({ proxyMode: 'request', proxyIds: pool })
      add('alice@example.com')
      add('bob@example.com')
      await run()
      const bulk = fake.bulkUpdates.filter((b) => b.extra?.openai_proxy_mode)
      expect(bulk).toHaveLength(2)
      for (const name of ['alice@example.com', 'bob@example.com']) {
        const acc = fake.accounts.find((a) => a.name === name)
        const call = bulk.find((b) => b.account_ids[0] === acc?.id)
        const ids = (call?.extra?.openai_proxy_ids as number[]) ?? []
        expect(call?.extra?.openai_proxy_mode).toBe('request')
        expect(ids).toHaveLength(3)
        expect(new Set(ids).size).toBe(3)
        expect(ids.every((id) => pool.includes(String(id)))).toBe(true)
        expect(ids).toContain(acc?.proxy_id)
      }
      expect(fake.credentialOps).toHaveLength(2)
      expect(statusOf('alice@example.com').status).toBe('imported')
    })

    it('按请求分散：可用代理只有 2 个时，每个账号使用这 2 个', async () => {
      await settings.save({ proxyMode: 'request', proxyIds: ['1', '2'] })
      add('alice@example.com')
      await run()
      const call = fake.bulkUpdates.find((b) => b.extra?.openai_proxy_mode)
      expect([...((call?.extra?.openai_proxy_ids as number[]) ?? [])].sort()).toEqual([1, 2])
    })

    it('按请求分散：启用的代理不足 2 个时，导入前就失败并说明原因，不创建账号', async () => {
      await settings.save({ proxyMode: 'request', proxyIds: ['1', '3'] }) // 3 已停用
      add('alice@example.com')
      await run()
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'import_failed' })
      expect(statusOf('alice@example.com').error).toContain('至少 2 个启用的代理')
      expect(fake.accounts.filter((a) => a.name === 'alice@example.com')).toHaveLength(0)
    })

    it('固定代理模式；没有可用代理时导入失败并给出原因', async () => {
      await settings.save({ proxyMode: 'fixed', proxyIds: ['1'] })
      add('alice@example.com')
      await run()
      expect(proxyOf('alice@example.com')).toEqual([1])

      await settings.save({ proxyMode: 'rotate', proxyIds: ['3'] }) // 3 已停用
      add('carol@example.com')
      await run()
      expect(statusOf('carol@example.com')).toMatchObject({ status: 'import_failed' })
      expect(statusOf('carol@example.com').error).toContain('没有可用的启用代理')
      expect(fake.accounts.filter((a) => a.name === 'carol@example.com')).toHaveLength(0)
    })
  })

  describe('登录通道', () => {
    it('Session Studio：不拉 ws_ 代理，传给授权站的代理池为空，日志写明通道', async () => {
      const logs: string[] = []
      runner.on('event', (e: JobEvent) => e.type === 'log' && logs.push(e.message))
      fake.proxies.length = 0 // 没有任何代理时，转换站通道会整批失败；Session Studio 不受影响
      await settings.save({ authProvider: 'session' })
      add('alice@example.com')
      await run()
      expect(authCalls).toEqual([{ emails: ['alice@example.com'], proxyPool: [] }])
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported' })
      expect(logs.join('\n')).toContain('Session Studio')
    })

    it('默认通道是转换站；authProvider 取值不合法时拒绝保存', async () => {
      expect(settings.get().authProvider).toBe('convert')
      await expect(settings.save({ authProvider: 'other' })).rejects.toThrow('authProvider')
    })
  })

  describe('账号倍率与上游模型', () => {
    const modelsOf = (email: string) => fake.accounts.filter((a) => a.name === email).map((a) => a.credentials.model_mapping)

    it('默认倍率 0.2 随导入请求发送，新账号的模型白名单同步为上游全部模型', async () => {
      add('alice@example.com')
      await run()
      const sent = (fake.importBodies[0].data as { accounts: { rate_multiplier: number }[] }).accounts[0]
      expect(sent.rate_multiplier).toBe(0.2)
      expect(fake.accounts[0].rate_multiplier).toBe(0.2)
      expect(modelsOf('alice@example.com')).toEqual([{ 'm-a': 'm-a', 'm-b': 'm-b', 'm-c': 'm-c' }])
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported' })
    })

    it('倍率为 null 时不发送，沿用转换站的值；自定义倍率照发', async () => {
      await settings.save({ rateMultiplier: null })
      add('alice@example.com')
      await run()
      expect((fake.importBodies[0].data as { accounts: object[] }).accounts[0]).not.toHaveProperty('rate_multiplier')
      await settings.save({ rateMultiplier: 0.5 })
      add('carol@example.com')
      await run()
      expect((fake.importBodies[1].data as { accounts: { rate_multiplier: number }[] }).accounts[0].rate_multiplier).toBe(0.5)
    })

    it('更新已有账号时也同步模型，不被转换站导出的白名单覆盖', async () => {
      const old = fake.seed('alice@example.com', { workspace: 'ws_p_alice', status: 'error', errorMessage: 'Token revoked' })
      old.rate_multiplier = 0.3
      fake.upstreamModels = ['m-x', 'm-y']
      add('alice@example.com')
      await run()
      expect(old.credentials.model_mapping).toEqual({ 'm-x': 'm-x', 'm-y': 'm-y' })
      expect(old.rate_multiplier).toBe(0.3) // 已有账号的倍率不改
    })

    it('同步上游模型失败：账号仍导入成功，日志写明原因', async () => {
      const logs: string[] = []
      runner.on('event', (e: JobEvent) => e.type === 'log' && logs.push(e.message))
      fake.upstreamModels = null
      add('alice@example.com')
      await run()
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported' })
      expect(modelsOf('alice@example.com')).toEqual([undefined])
      expect(logs.join('\n')).toContain('同步上游模型失败')
    })

    it('倍率不合法时拒绝保存', async () => {
      await expect(settings.save({ rateMultiplier: -1 })).rejects.toThrow('rateMultiplier')
      await expect(settings.save({ rateMultiplier: '0.2' })).rejects.toThrow('rateMultiplier')
    })
  })

  describe('凭证运营登记', () => {
    it('默认开启：导入后为每个账号登记邮箱、密码与 2FA 密钥', async () => {
      add('alice@example.com')
      await run()
      expect(fake.credentialOps).toEqual([expect.objectContaining({
        account_id: fake.accounts[0].id, login_email: 'alice@example.com', credential_mode: 'password_totp',
        proxy_source: 'account', password: 'pw-alice@example.com', totp_secret: 'MFASECRET', enabled: true, auto_relogin_enabled: true,
      })])
    })

    it('更新已有账号时也登记', async () => {
      const old = fake.seed('alice@example.com', { workspace: 'ws_p_alice', status: 'error', errorMessage: 'Token revoked' })
      add('alice@example.com')
      await run()
      expect(fake.credentialOps.map((b) => b.account_id)).toContain(old.id)
    })

    it('关闭后不登记', async () => {
      await settings.save({ registerCredentialOps: false })
      add('alice@example.com')
      await run()
      expect(fake.credentialOps).toEqual([])
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported' })
    })

    it('登记失败：账号仍导入成功，日志写明原因且不含密码', async () => {
      const logs: string[] = []
      runner.on('event', (e: JobEvent) => e.type === 'log' && logs.push(e.message))
      fake.failCredentialOps = true
      add('alice@example.com')
      await run()
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported' })
      expect(logs.join('\n')).toContain('登记凭证运营失败')
      expect(logs.join('\n')).not.toContain('pw-alice@example.com')
    })
  })

  describe('WS 与视频原声', () => {
    const wsCalls = () => fake.bulkUpdates.filter((b) => b.extra?.codex_video_read_audio !== undefined)

    it('默认开启：导入后写入 ctx_pool 和读取原声', async () => {
      add('alice@example.com')
      await run()
      expect(wsCalls()).toEqual([{
        account_ids: [fake.accounts[0].id],
        extra: {
          openai_oauth_responses_websockets_v2_mode: 'ctx_pool',
          openai_oauth_responses_websockets_v2_enabled: true,
          codex_video_read_audio: true,
        },
      }])
    })

    it('关闭后不写入', async () => {
      await settings.save({ enableWsAndAudio: false })
      add('alice@example.com')
      await run()
      expect(wsCalls()).toEqual([])
    })
  })

  describe('复用已有代理与更新已有账号', () => {
    it('同邮箱已有账号绑定了启用的代理：新工作空间的账号复用它，且不推进轮换游标', async () => {
      await settings.save({ proxyMode: 'rotate', proxyIds: ['1', '2'] })
      fake.seed('alice@example.com', { workspace: 'ws_old', proxyId: 2, status: 'error', errorMessage: 'Token revoked' })
      add('alice@example.com', 'carol@example.com')
      await run()
      expect(proxyOf('alice@example.com')).toEqual([2, 2]) // 旧账号保持，新建的复用
      expect(proxyOf('carol@example.com')).toEqual([1]) // carol 仍从游标 0 开始
    })

    it('代理策略为「不指定」时也复用', async () => {
      fake.seed('alice@example.com', { workspace: 'ws_old', proxyId: 1, status: 'error', errorMessage: 'Token revoked' })
      add('alice@example.com')
      await run()
      expect(proxyOf('alice@example.com')).toEqual([1, 1])
    })

    it('已有代理已停用：改按策略选择', async () => {
      await settings.save({ proxyMode: 'fixed', proxyIds: ['1'] })
      fake.seed('alice@example.com', { workspace: 'ws_old', proxyId: 3, status: 'error', errorMessage: 'Token revoked' })
      add('alice@example.com')
      await run()
      expect(proxyOf('alice@example.com')).toEqual([3, 1])
    })

    it('复用开关关闭：按策略选择', async () => {
      await settings.save({ proxyMode: 'fixed', proxyIds: ['1'], reuseProxy: false })
      fake.seed('alice@example.com', { workspace: 'ws_old', proxyId: 2, status: 'error', errorMessage: 'Token revoked' })
      add('alice@example.com')
      await run()
      expect(proxyOf('alice@example.com')).toEqual([2, 1])
    })

    it('同邮箱多个旧账号：取已绑定代理的那个', async () => {
      fake.seed('alice@example.com', { workspace: 'ws_x', status: 'error', errorMessage: 'Token revoked' })
      fake.seed('alice@example.com', { workspace: 'ws_y', proxyId: 2, status: 'error', errorMessage: 'Token revoked' })
      add('alice@example.com')
      await run()
      expect(proxyOf('alice@example.com')).toEqual([null, 2, 2])
    })

    it('同邮箱同工作空间已有账号：更新凭据并恢复 active，保留原代理与分组，不新建', async () => {
      const old = fake.seed('alice@example.com', { workspace: 'ws_p_alice', proxyId: 2, groupIds: [7], status: 'error', errorMessage: 'Token revoked (401)' })
      await settings.save({ proxyMode: 'fixed', proxyIds: ['1'], groupIds: ['2'] })
      add('alice@example.com')
      await run()
      expect(fake.accounts).toHaveLength(1)
      expect(fake.importBodies).toEqual([]) // 没有调用导入接口
      expect(fake.updates).toHaveLength(1)
      expect(old).toMatchObject({ status: 'active', error_message: '', proxy_id: 2, group_ids: [7] })
      expect(old.credentials.refresh_token).toBe('rt_fake_alice_0123456789')
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported', sub2apiAccountIds: String(old.id) })
    })

    it('多个工作空间：已有的更新、缺少的新建', async () => {
      const biz = fake.seed('multi-carol@example.com', { workspace: 'ws_b_multi-carol', plan: 'team', proxyId: 2, status: 'error', errorMessage: 'Token revoked' })
      add('multi-carol@example.com')
      await run()
      expect(fake.accounts).toHaveLength(2)
      expect(fake.updates.map((u) => u.id)).toEqual([biz.id])
      expect(biz.status).toBe('active')
      const created = fake.accounts.find((a) => a.id !== biz.id)!
      expect(created.credentials.chatgpt_account_id).toBe('ws_p_multi-carol')
      expect(created.proxy_id).toBe(2) // 新建的复用旧账号的代理
      expect(statusOf('multi-carol@example.com').sub2apiAccountIds?.split(',').sort()).toEqual([String(biz.id), String(created.id)].sort())
    })
  })

  describe('sub2api 中状态正常的账号', () => {
    it('同邮箱账号全部 active：不授权、不覆盖，只记录本地', async () => {
      const a = fake.seed('alice@example.com', { workspace: 'ws_p_alice', proxyId: 2, groupIds: [7] })
      const before = JSON.stringify(a.credentials)
      add('alice@example.com', 'carol@example.com')
      const jobId = await run()
      expect(authCalls.flatMap((c) => c.emails)).toEqual(['carol@example.com']) // alice 没有授权
      expect(fake.updates).toEqual([])
      expect(JSON.stringify(a.credentials)).toBe(before)
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'imported', sub2apiAccountIds: String(a.id), hasRt: false })
      const item = repo.getJob(jobId)!.items.find((i) => i.email === 'alice@example.com')
      expect(item?.message).toContain('状态正常')
    })

    it('同邮箱有任一账号 error：照常授权并更新', async () => {
      fake.seed('alice@example.com', { workspace: 'ws_x' })
      fake.seed('alice@example.com', { workspace: 'ws_p_alice', status: 'error', errorMessage: 'Token revoked' })
      add('alice@example.com')
      await run()
      expect(authCalls.flatMap((c) => c.emails)).toEqual(['alice@example.com'])
      expect(fake.updates).toHaveLength(1)
    })

    it('无法查询 sub2api：不授权，记为 import_failed', async () => {
      add('alice@example.com')
      const broken = new JobRunner(repo, new Sub2apiClient('http://127.0.0.1:1', 'KEY', { retries: 0, timeoutMs: 500 }), stubAuthSite(authCalls), { batchSize: 2, batchTimeoutMs: 30_000 }, settings)
      broken.start({})
      await broken.whenIdle()
      expect(authCalls).toEqual([])
      expect(statusOf('alice@example.com')).toMatchObject({ status: 'import_failed' })
      expect(statusOf('alice@example.com').error).toContain('未授权')
    })
  })

  describe('清理 free', () => {
    it('开关默认关闭：free 空间的账号照常导入', async () => {
      add('free-alice@example.com')
      await run()
      expect(statusOf('free-alice@example.com')).toMatchObject({ status: 'imported' })
      expect(fake.accounts).toHaveLength(1)
    })

    it('开启后授权结果只有 free：不导入，本地记为 free_only 并清除暂存结果', async () => {
      await settings.save({ cleanupFree: true })
      add('free-alice@example.com')
      const jobId = await run()
      expect(fake.importBodies).toEqual([])
      expect(fake.accounts).toEqual([])
      expect(statusOf('free-alice@example.com')).toMatchObject({ status: 'free_only', hasRt: false, sub2apiAccountIds: null })
      expect(repo.getJob(jobId)!.items[0].status).toBe('free_only')
      expect(events.some((e) => e.type === 'item' && e.status === 'free_only')).toBe(true)
    })

    it('开启后同时有 free 与付费空间：只导入付费空间', async () => {
      await settings.save({ cleanupFree: true })
      // multi 的个人空间是 plus、Business 是 team，都不是 free；这里把 plus 改成 free 来构造混合结果
      const auth = stubAuthSite()
      const mixed: AuthSiteClient = {
        authorizeBatch: async (accounts, opts) => {
          const rs = await auth.authorizeBatch(accounts, opts)
          return rs.map((r) => ({ ...r, accounts: r.accounts?.map((a, i) => (i === 0 ? { ...a, credentials: { ...a.credentials, plan_type: 'free' } } : a)) }))
        },
      }
      runner = makeRunner(mixed)
      add('multi-carol@example.com')
      await run()
      expect(fake.accounts.map((a) => a.credentials.plan_type)).toEqual(['team'])
      expect(statusOf('multi-carol@example.com')).toMatchObject({ status: 'imported' })
    })
  })

  it('已暂存授权结果损坏时置 import_failed 并提示重新授权', async () => {
    add('alice@example.com')
    const id = repo.list({}).items[0].id
    repo.saveRt(id, '{not-json')
    repo.setStatus(id, 'authorized')
    await run()
    expect(statusOf('alice@example.com')).toMatchObject({ status: 'import_failed' })
    expect(statusOf('alice@example.com').error).toContain('重新授权')
  })

  it('同一时刻只允许一个任务；没有可运行账号时报错', async () => {
    expect(() => runner.start({})).toThrow(NothingToRunError)
    add('alice@example.com')
    runner.start({})
    expect(() => runner.start({})).toThrow(JobAlreadyRunningError)
    await runner.whenIdle()
  })
})
