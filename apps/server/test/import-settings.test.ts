import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Sub2apiClient } from '../src/clients/sub2api-client'
import { FieldCrypto } from '../src/db/crypto'
import { Repository } from '../src/db/repository'
import { DEFAULT_IMPORT_SETTINGS, ImportSettingsService, SettingsError, normalizeSettings } from '../src/services/import-settings'
import { startFakeSub2api, type FakeSub2api } from './fake-sub2api'

/**
 * 导入配置：校验、保存前核对 sub2api、代理选择。
 * @author wangzhong
 */
describe('normalizeSettings', () => {
  it('空输入得到默认值', () => expect(normalizeSettings({})).toEqual(DEFAULT_IMPORT_SETTINGS))
  it('去重分组与代理', () => {
    const s = normalizeSettings({ groupIds: ['g', 'g'], proxyMode: 'rotate', proxyIds: ['p', 'p', 'q'] })
    expect(s.groupIds).toEqual(['g'])
    expect(s.proxyIds).toEqual(['p', 'q'])
  })
  it('并发与优先级可为 null（沿用转换站的值）或正整数', () => {
    expect(normalizeSettings({ concurrencyLimit: 8, priority: 3 })).toMatchObject({ concurrencyLimit: 8, priority: 3 })
    expect(normalizeSettings({ concurrencyLimit: null, priority: null })).toMatchObject({ concurrencyLimit: null, priority: null })
  })
  it.each([
    [{ priority: 0 }, 'priority'],
    [{ priority: 1.5 }, 'priority'],
    [{ concurrencyLimit: 0 }, 'concurrencyLimit'],
    [{ proxyMode: 'x' }, 'proxyMode'],
    [{ proxyMode: 'fixed', proxyIds: [] }, '恰好选择 1 个'],
    [{ proxyMode: 'request', proxyIds: ['1'] }, '至少选择 2 个'],
    [{ groupIds: 'g' }, 'groupIds'],
    [{ cleanupFree: 'yes' }, 'cleanupFree'],
    [{ registerCredentialOps: 1 }, 'registerCredentialOps'],
    [{ reuseProxy: 1 }, 'reuseProxy'],
  ])('拒绝非法输入 %j', (input, msg) => {
    expect(() => normalizeSettings(input)).toThrow(SettingsError)
    expect(() => normalizeSettings(input)).toThrow(msg)
  })
})

describe('ImportSettingsService', () => {
  let fake: FakeSub2api
  let repo: Repository
  let svc: ImportSettingsService
  beforeEach(async () => {
    fake = await startFakeSub2api('KEY')
    repo = new Repository(':memory:', new FieldCrypto(Buffer.alloc(32, 3)))
    svc = new ImportSettingsService(repo, new Sub2apiClient(fake.url, 'KEY'))
  })
  afterEach(async () => {
    repo.close()
    await fake.close()
  })

  it('保存前核对 sub2api：未知分组或代理被拒绝，保存失败不改变原配置', async () => {
    await expect(svc.save({ groupIds: ['nope'] })).rejects.toThrow('不存在这些分组')
    await expect(svc.save({ groupIds: ['9'] })).rejects.toThrow('不存在这些分组') // 9 是 anthropic 分组
    await expect(svc.save({ proxyMode: 'fixed', proxyIds: ['nope'] })).rejects.toThrow('不存在这些代理')
    expect(svc.get()).toEqual(DEFAULT_IMPORT_SETTINGS)
    await svc.save({ groupIds: ['2'] })
    expect(svc.get().groupIds).toEqual(['2'])
  })

  it('resolve：默认配置不指定分组和代理；分组、并发、优先级、倍率进入 extras', async () => {
    expect(await svc.resolve()).toMatchObject({ extras: { groupIds: [], concurrency: null, priority: null }, proxyId: undefined })
    await svc.save({ groupIds: ['2', '7'], concurrencyLimit: 9, priority: 4 })
    const t = await svc.resolve()
    expect(t.extras).toEqual({ groupIds: ['2', '7'], concurrency: 9, priority: 4, rateMultiplier: 0.2 })
    expect(t.description).toContain('分组 2 个')
  })

  it('resolve：固定代理；最少使用只在启用代理里选；没有可用代理时抛出 SettingsError', async () => {
    await svc.save({ proxyMode: 'fixed', proxyIds: ['1'] })
    expect((await svc.resolve()).proxyId).toBe('1')
    await svc.save({ proxyMode: 'least_used' })
    const t = await svc.resolve()
    expect(t.proxyId).toBe('2') // b 绑定 1 个最少；c 已停用；ws_ 代理绑定数高
    expect(t.description).toContain('最少使用')
    await svc.save({ proxyMode: 'rotate', proxyIds: ['3'] })
    await expect(svc.resolve()).rejects.toThrow('没有可用的启用代理')
  })

  it('resolve：轮换按顺序循环；复用已有代理不推进游标；已有代理停用或不存在时改按策略', async () => {
    await svc.save({ proxyMode: 'rotate', proxyIds: ['1', '2'] })
    expect((await svc.resolve()).proxyId).toBe('1')
    const reused = await svc.resolve('2')
    expect(reused.proxyId).toBe('2')
    expect(reused.description).toContain('复用账号已有代理 b')
    expect((await svc.resolve()).proxyId).toBe('2') // 复用没有推进游标
    expect((await svc.resolve()).proxyId).toBe('1')
    const stopped = await svc.resolve('3')
    expect(stopped.description).toContain('已停用')
    expect(stopped.proxyId).toBe('2')
    expect((await svc.resolve('999')).description).toContain('已不存在')
  })

  it('reuseProxy 关闭时不复用', async () => {
    await svc.save({ proxyMode: 'fixed', proxyIds: ['1'], reuseProxy: false })
    expect((await svc.resolve('2')).proxyId).toBe('1')
  })
})
