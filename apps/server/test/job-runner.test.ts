import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PlaywrightAuthSiteClient } from '../src/clients/auth-site-client'
import { CprClient } from '../src/clients/cpr-client'
import { FieldCrypto } from '../src/db/crypto'
import { Repository } from '../src/db/repository'
import { JobAlreadyRunningError, JobRunner, NothingToRunError, type JobEvent } from '../src/services/job-runner'
import { startFakeAuthSite, type FakeSite } from './fake-auth-site'
import { startFakeCpr, type FakeCpr } from './fake-cpr'

describe('JobRunner 端到端（授权站桩 + cpr 桩 + 真实 Chromium）', () => {
  let site: FakeSite
  let cpr: FakeCpr
  let repo: Repository
  let runner: JobRunner
  let events: JobEvent[]

  beforeEach(async () => {
    site = await startFakeAuthSite()
    cpr = await startFakeCpr('KEY')
    repo = new Repository(':memory:', new FieldCrypto(Buffer.alloc(32, 9)))
    runner = new JobRunner(
      repo,
      new CprClient(cpr.url, 'KEY', { retries: 0, backoffMs: 1 }),
      new PlaywrightAuthSiteClient(site.url, true),
      { batchSize: 2, batchTimeoutMs: 30_000 },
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

  it('同一时刻只允许一个任务；没有可运行账号时报错', async () => {
    expect(() => runner.start({})).toThrow(NothingToRunError)
    add('alice@example.com')
    runner.start({})
    expect(() => runner.start({})).toThrow(JobAlreadyRunningError)
    await runner.whenIdle()
  })
})
