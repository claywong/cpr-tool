import type { CprClient, ImportExtras } from '../clients/cpr-client'
import type { Repository } from '../db/repository'

/**
 * 导入配置：决定导入 cpr 时使用的分组、账号设置和出口代理。
 * - groupIds 为空：不传 settings，新账号未分组，使用 cpr 默认值。
 * - proxyMode：none 不指定；fixed 固定一个；rotate 在所选代理间按顺序轮换（未选则用全部启用代理）；
 *   least_used 每次选「启用且绑定账号数最少」的代理。
 * @author wangzhong
 */
export type ProxyMode = 'none' | 'fixed' | 'rotate' | 'least_used'

export interface ImportSettings {
  groupIds: string[]
  enabled: boolean
  weight: number
  concurrencyLimit: number | null
  proxyMode: ProxyMode
  proxyIds: string[]
  /** 重新导入时，把上次导入记录的上游工作空间 ID 传给授权站，避免选到别的空间而在 cpr 产生重复账号 */
  pinWorkspace: boolean
  /** 导入后自动清理 free 账号：新账号是 free 则删除它；新账号不是 free 则删除同邮箱的 free 账号 */
  cleanupFree: boolean
  /** 账号在 cpr 中已有出口代理时复用它，不再按代理策略重新选 */
  reuseProxy: boolean
}

export const DEFAULT_IMPORT_SETTINGS: ImportSettings = {
  groupIds: [],
  enabled: true,
  weight: 1, // 与 cpr 现有账号的常见值一致
  concurrencyLimit: null, // 继承 cpr 运行参数
  proxyMode: 'none',
  proxyIds: [],
  pinWorkspace: false,
  cleanupFree: false,
  reuseProxy: true,
}

const SETTINGS_KEY = 'import'
const CURSOR_KEY = 'proxyCursor'
const MODES: ProxyMode[] = ['none', 'fixed', 'rotate', 'least_used']

/** `socks5://1.2.3.4:1080` → `1.2.3.4:1080`；无法解析时原样返回。 */
export function endpointOf(endpoint: string): string {
  return endpoint.replace(/^[a-z0-9+.-]+:\/\//i, '')
}

export class SettingsError extends Error {}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0)

/** 校验并规范化用户提交的配置（不访问 cpr）。 */
export function normalizeSettings(input: unknown): ImportSettings {
  const o = (input ?? {}) as Record<string, unknown>
  const merged = { ...DEFAULT_IMPORT_SETTINGS, ...o }
  if (!isStringArray(merged.groupIds)) throw new SettingsError('groupIds 必须是字符串数组')
  if (!isStringArray(merged.proxyIds)) throw new SettingsError('proxyIds 必须是字符串数组')
  if (typeof merged.enabled !== 'boolean') throw new SettingsError('enabled 必须是布尔值')
  if (typeof merged.pinWorkspace !== 'boolean') throw new SettingsError('pinWorkspace 必须是布尔值')
  if (typeof merged.reuseProxy !== 'boolean') throw new SettingsError('reuseProxy 必须是布尔值')
  if (typeof merged.cleanupFree !== 'boolean') throw new SettingsError('cleanupFree 必须是布尔值')
  if (!Number.isInteger(merged.weight) || merged.weight < 1 || merged.weight > 100) {
    throw new SettingsError('weight 必须是 1–100 的整数')
  }
  const cl = merged.concurrencyLimit
  if (cl !== null && !(Number.isInteger(cl) && (cl as number) >= 1)) {
    throw new SettingsError('concurrencyLimit 必须是正整数或 null（继承 cpr 默认）')
  }
  if (!MODES.includes(merged.proxyMode as ProxyMode)) throw new SettingsError('proxyMode 取值不合法')
  if (merged.proxyMode === 'fixed' && merged.proxyIds.length !== 1) {
    throw new SettingsError('固定代理模式必须恰好选择 1 个代理')
  }
  return {
    groupIds: [...new Set(merged.groupIds)],
    enabled: merged.enabled,
    weight: merged.weight as number,
    concurrencyLimit: cl as number | null,
    proxyMode: merged.proxyMode as ProxyMode,
    proxyIds: [...new Set(merged.proxyIds)],
    pinWorkspace: merged.pinWorkspace,
    cleanupFree: merged.cleanupFree,
    reuseProxy: merged.reuseProxy,
  }
}

export interface ResolvedTarget {
  extras: ImportExtras
  /** 用于日志的说明，不含地址和凭据 */
  description: string
}

export class ImportSettingsService {
  constructor(
    private readonly repo: Repository,
    private readonly cpr: CprClient,
  ) {}

  get(): ImportSettings {
    return { ...DEFAULT_IMPORT_SETTINGS, ...(this.repo.getSetting<Partial<ImportSettings>>(SETTINGS_KEY) ?? {}) }
  }

  /** 保存前向 cpr 核对分组和代理是否存在。cpr 不可达时拒绝保存，避免存下无效引用。 */
  async save(input: unknown): Promise<ImportSettings> {
    const settings = normalizeSettings(input)
    if (settings.groupIds.length > 0) {
      const known = new Set((await this.cpr.listGroups()).map((g) => g.id))
      const bad = settings.groupIds.filter((id) => !known.has(id))
      if (bad.length > 0) throw new SettingsError(`cpr 中不存在这些分组：${bad.join('、')}`)
    }
    if (settings.proxyIds.length > 0) {
      const known = new Set((await this.cpr.listProxies()).map((p) => p.id))
      const bad = settings.proxyIds.filter((id) => !known.has(id))
      if (bad.length > 0) throw new SettingsError(`cpr 中不存在这些代理：${bad.join('、')}`)
    }
    this.repo.setSetting(SETTINGS_KEY, settings)
    this.repo.setSetting(CURSOR_KEY, 0)
    return settings
  }

  /**
   * 为一次导入决定分组设置与出口代理。每个账号调用一次。
   * @param reuseProxyId 该账号在 cpr 中已绑定的代理 ID。开启「复用代理」且该代理仍启用时直接使用，不推进轮换游标。
   */
  async resolve(reuseProxyId?: string | null): Promise<ResolvedTarget> {
    const s = this.get()
    const extras: ImportExtras = {}
    const notes: string[] = []
    if (s.groupIds.length > 0) {
      extras.settings = {
        enabled: s.enabled,
        concurrencyLimit: s.concurrencyLimit,
        weight: s.weight,
        groupIds: s.groupIds,
      }
      notes.push(`分组 ${s.groupIds.length} 个`)
    }
    let reused = false
    if (s.reuseProxy && reuseProxyId) {
      const hit = (await this.cpr.listProxies()).find((p) => p.id === reuseProxyId)
      if (hit?.enabled) {
        extras.outboundProxyId = hit.id
        notes.push(`复用账号已有代理 ${hit.name}（${endpointOf(hit.endpoint)}）`)
        reused = true
      } else {
        notes.push(`账号已有代理${hit ? '已停用' : '已不存在'}，改按代理策略选择`)
      }
    }
    if (reused) {
      // 已复用，不再按策略选代理
    } else if (s.proxyMode === 'fixed') {
      extras.outboundProxyId = s.proxyIds[0]
      const hit = (await this.cpr.listProxies()).find((p) => p.id === s.proxyIds[0])
      notes.push(`固定代理 ${hit ? `${hit.name}（${endpointOf(hit.endpoint)}）` : s.proxyIds[0]}`)
    } else if (s.proxyMode === 'rotate' || s.proxyMode === 'least_used') {
      const all = (await this.cpr.listProxies()).filter((p) => p.enabled)
      const pool = s.proxyMode === 'rotate' && s.proxyIds.length > 0 ? all.filter((p) => s.proxyIds.includes(p.id)) : all
      if (pool.length === 0) throw new SettingsError('没有可用的启用代理，请检查导入配置')
      if (s.proxyMode === 'least_used') {
        const chosen = pool.reduce((a, b) => (b.accountCount < a.accountCount ? b : a))
        extras.outboundProxyId = chosen.id
        notes.push(`代理 ${chosen.name}（${endpointOf(chosen.endpoint)}，最少使用，已绑定 ${chosen.accountCount} 个账号）`)
      } else {
        const cursor = this.repo.getSetting<number>(CURSOR_KEY) ?? 0
        const chosen = pool[cursor % pool.length]
        this.repo.setSetting(CURSOR_KEY, (cursor + 1) % pool.length)
        extras.outboundProxyId = chosen.id
        notes.push(`代理 ${chosen.name}（${endpointOf(chosen.endpoint)}，轮换）`)
      }
    }
    return { extras, description: notes.length ? notes.join('，') : '默认（不指定分组和代理）' }
  }
}
