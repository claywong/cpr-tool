import { describe, expect, it } from 'vitest'
import { DEFAULT_IMPORT_SETTINGS, ImportSettingsService, SettingsError, normalizeSettings } from '../src/services/import-settings'
import { CprClient } from '../src/clients/cpr-client'
import { FieldCrypto } from '../src/db/crypto'
import { Repository } from '../src/db/repository'
import { startFakeCpr } from './fake-cpr'

describe('normalizeSettings', () => {
  it('空输入得到默认值', () => expect(normalizeSettings({})).toEqual(DEFAULT_IMPORT_SETTINGS))
  it('去重分组与代理', () => {
    const s = normalizeSettings({ groupIds: ['g', 'g'], proxyMode: 'rotate', proxyIds: ['p', 'p', 'q'] })
    expect(s.groupIds).toEqual(['g'])
    expect(s.proxyIds).toEqual(['p', 'q'])
  })
  it.each([
    [{ weight: 0 }, 'weight'],
    [{ weight: 101 }, 'weight'],
    [{ concurrencyLimit: 0 }, 'concurrencyLimit'],
    [{ proxyMode: 'x' }, 'proxyMode'],
    [{ proxyMode: 'fixed', proxyIds: [] }, '恰好选择 1 个'],
    [{ groupIds: 'g' }, 'groupIds'],
  ])('拒绝非法输入 %j', (input, msg) => {
    expect(() => normalizeSettings(input)).toThrow(SettingsError)
    expect(() => normalizeSettings(input)).toThrow(msg)
  })
})

describe('ImportSettingsService.save', () => {
  it('保存前核对 cpr：未知分组或代理被拒绝，保存失败不改变原配置', async () => {
    const cpr = await startFakeCpr('KEY')
    const repo = new Repository(':memory:', new FieldCrypto(Buffer.alloc(32, 3)))
    const svc = new ImportSettingsService(repo, new CprClient(cpr.url, 'KEY'))
    await expect(svc.save({ groupIds: ['nope'] })).rejects.toThrow('不存在这些分组')
    await expect(svc.save({ proxyMode: 'fixed', proxyIds: ['nope'] })).rejects.toThrow('不存在这些代理')
    expect(svc.get()).toEqual(DEFAULT_IMPORT_SETTINGS)
    await svc.save({ groupIds: ['grp_ok'] })
    expect(svc.get().groupIds).toEqual(['grp_ok'])
    repo.close()
    await cpr.close()
  })
})
