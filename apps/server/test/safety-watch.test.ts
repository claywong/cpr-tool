import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Sub2apiClient } from '../src/clients/sub2api-client'
import { Repository } from '../src/db/repository'
import { FieldCrypto } from '../src/db/crypto'
import { SafetySettingsError, SafetyWatch } from '../src/services/safety-watch'
import { startFakeSub2api, type FakeSub2api } from './fake-sub2api'

/**
 * 安全拦截监测：同一账号短时间内集中被拦截时暂停调度并告警。
 * @author wangzhong
 */
const NOW = new Date('2026-12-24T06:10:00Z')
const MESSAGE = 'This request was blocked by our safety systems. Reason: Potentially unintended activity.'

describe('安全拦截监测', () => {
  let fake: FakeSub2api
  let repo: Repository
  let watch: SafetyWatch
  let sent: string[]

  beforeEach(async () => {
    sent = []
    fake = await startFakeSub2api('KEY')
    repo = new Repository(':memory:', new FieldCrypto(Buffer.alloc(32, 5)))
    watch = new SafetyWatch(repo, new Sub2apiClient(fake.url, 'KEY', { retries: 0 }), () => NOW, async (text) => { sent.push(text) })
  })
  afterEach(async () => { await fake.close() })

  /** 放入 n 个同在分组 2 的账号 */
  const seed = (n: number) => {
    for (let i = 1; i <= n; i += 1) fake.seed(`a${i}@example.com`)
    for (const a of fake.accounts) a.group_ids = [2]
  }
  const blocks = (accountId: number, n: number, minutesAgo = 1) => {
    const items = Array.from({ length: n }, () => ({
      account_id: accountId, group_id: 2, message: MESSAGE, created_at: new Date(NOW.getTime() - minutesAgo * 60_000).toISOString(),
    }))
    const q = new URLSearchParams({ q: 'Potentially unintended activity', time_range: '1h', view: 'all', page: '1', page_size: '200' })
    fake.ops[`errors?${q}`] = { items }
  }
  const schedulable = () => fake.accounts.map((a) => a.schedulable)

  it('达到次数时暂停该账号并通知；旧报错不会让手动恢复的账号再次暂停', async () => {
    seed(2)
    blocks(1, 5)
    const r = await watch.tick()
    expect(r.hits[0]).toMatchObject({ accountId: '1', count: 5, action: 'paused' })
    expect(schedulable()).toEqual([false, true])
    expect(sent).toHaveLength(1)
    fake.accounts[0].schedulable = true
    expect((await watch.tick()).hits).toEqual([])
    expect(schedulable()).toEqual([true, true])
  })

  it('次数不足、或报错在时间窗之外时不动作', async () => {
    seed(2)
    blocks(1, 4)
    expect((await watch.tick()).hits).toEqual([])
    blocks(1, 9, 6)
    expect((await watch.tick()).hits).toEqual([])
    expect(sent).toHaveLength(0)
  })

  it('分组里没有其他可调度账号时只告警，且不重复通知', async () => {
    seed(1)
    blocks(1, 5)
    expect((await watch.tick()).hits[0]).toMatchObject({ action: 'alerted' })
    expect((await watch.tick()).hits[0]).toMatchObject({ action: 'quiet' })
    expect(schedulable()).toEqual([true])
    expect(sent).toHaveLength(1)
  })

  it('关闭自动暂停时只告警', async () => {
    seed(2)
    blocks(1, 5)
    watch.saveSettings({ enabled: true, autoPause: false })
    expect((await watch.tick()).hits[0]).toMatchObject({ action: 'alerted' })
    expect(schedulable()).toEqual([true, true])
  })

  it('拒绝不合法的配置；接口失败时记录一次错误', async () => {
    expect(() => watch.saveSettings({ threshold: 0 })).toThrow(SafetySettingsError)
    await watch.tick()
    await watch.tick()
    expect(repo.listGuardEvents().filter((e) => e.kind === 'safety_error')).toHaveLength(1)
  })
})
