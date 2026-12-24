import type { ImportExtras, Sub2apiClient } from '../clients/sub2api-client'
import type { Repository } from '../db/repository'
import { AUTH_PROVIDERS, type AuthProvider } from '../clients/auth-router'

/**
 * 导入配置：决定导入 sub2api 时使用的分组、并发、优先级和账号代理。
 * - groupIds 为空：账号不加入任何分组。
 * - concurrencyLimit / priority / rateMultiplier 为 null：沿用转换站导出的值。
 * - proxyMode：none 不指定；fixed 固定一个；rotate 在所选代理间按顺序轮换（未选则用全部启用代理）；
 *   least_used 每次选「启用且绑定账号数最少」的代理；
 *   request 按请求分散：每个新账号同时可用所选的全部代理（至少 2 个），逻辑请求走在途较少的一个。
 * - reuseProxy：同邮箱在 sub2api 里已有账号并绑定了启用的代理时，新账号沿用该代理，不再按策略选。
 * @author wangzhong
 */
export type ProxyMode = 'none' | 'fixed' | 'rotate' | 'least_used' | 'request'

export interface ImportSettings {
  groupIds: string[]
  concurrencyLimit: number | null
  priority: number | null
  /** 账号计费倍率（>=0）；null 沿用转换站的值 */
  rateMultiplier: number | null
  /** 登录通道：convert 转换站（支持代理池）；session Session Studio（不支持代理池） */
  authProvider: AuthProvider
  proxyMode: ProxyMode
  proxyIds: string[]
  /** 导入时丢弃 free 空间的账号；全部是 free 时本地状态记为 free_only */
  cleanupFree: boolean
  /** 同邮箱已有账号绑定了代理时复用它，不再按代理策略重新选 */
  reuseProxy: boolean
  /** 导入后把账号的密码与 2FA 密钥登记到 sub2api 的凭证运营（用于巡检与自动重登） */
  registerCredentialOps: boolean
  /** 导入后开启账号的 WS mode ctx_pool 和读取视频原声 */
  enableWsAndAudio: boolean
}

export const DEFAULT_IMPORT_SETTINGS: ImportSettings = {
  groupIds: [],
  concurrencyLimit: null,
  priority: null,
  rateMultiplier: 0.2,
  authProvider: 'convert',
  proxyMode: 'none',
  proxyIds: [],
  cleanupFree: false,
  reuseProxy: true,
  registerCredentialOps: true,
  enableWsAndAudio: true,
}

const SETTINGS_KEY = 'import'
/** 「按请求分散」模式下，每个新账号随机分配的代理个数。 */
const REQUEST_PROXY_COUNT = 3
const CURSOR_KEY = 'proxyCursor'
const MODES: ProxyMode[] = ['none', 'fixed', 'rotate', 'least_used', 'request']

/** `socks5://1.2.3.4:1080` → `1.2.3.4:1080`；无法解析时原样返回。 */
export function endpointOf(endpoint: string): string {
  return endpoint.replace(/^[a-z0-9+.-]+:\/\//i, '')
}

export class SettingsError extends Error {}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0)
const isPosIntOrNull = (v: unknown): boolean => v === null || (Number.isInteger(v) && (v as number) >= 1)

/** 校验并规范化用户提交的配置（不访问 sub2api）。 */
export function normalizeSettings(input: unknown): ImportSettings {
  const o = (input ?? {}) as Record<string, unknown>
  const merged = { ...DEFAULT_IMPORT_SETTINGS, ...o }
  if (!isStringArray(merged.groupIds)) throw new SettingsError('groupIds 必须是字符串数组')
  if (!isStringArray(merged.proxyIds)) throw new SettingsError('proxyIds 必须是字符串数组')
  if (typeof merged.reuseProxy !== 'boolean') throw new SettingsError('reuseProxy 必须是布尔值')
  if (typeof merged.registerCredentialOps !== 'boolean') throw new SettingsError('registerCredentialOps 必须是布尔值')
  if (typeof merged.enableWsAndAudio !== 'boolean') throw new SettingsError('enableWsAndAudio 必须是布尔值')
  if (typeof merged.cleanupFree !== 'boolean') throw new SettingsError('cleanupFree 必须是布尔值')
  if (!isPosIntOrNull(merged.concurrencyLimit)) throw new SettingsError('concurrencyLimit 必须是正整数或 null（沿用转换站的值）')
  if (!isPosIntOrNull(merged.priority)) throw new SettingsError('priority 必须是正整数或 null（沿用转换站的值）')
  if (!AUTH_PROVIDERS.includes(merged.authProvider as AuthProvider)) throw new SettingsError('authProvider 取值不合法')
  const rate = merged.rateMultiplier
  if (rate !== null && !(typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 && rate <= 1000)) {
    throw new SettingsError('rateMultiplier 必须是 0–1000 的数字或 null（沿用转换站的值）')
  }
  if (!MODES.includes(merged.proxyMode as ProxyMode)) throw new SettingsError('proxyMode 取值不合法')
  if (merged.proxyMode === 'fixed' && merged.proxyIds.length !== 1) {
    throw new SettingsError('固定代理模式必须恰好选择 1 个代理')
  }
  if (merged.proxyMode === 'request' && new Set(merged.proxyIds).size < 2) {
    throw new SettingsError('按请求分散模式至少选择 2 个代理')
  }
  return {
    groupIds: [...new Set(merged.groupIds)],
    concurrencyLimit: merged.concurrencyLimit as number | null,
    priority: merged.priority as number | null,
    rateMultiplier: rate as number | null,
    authProvider: merged.authProvider as AuthProvider,
    proxyMode: merged.proxyMode as ProxyMode,
    proxyIds: [...new Set(merged.proxyIds)],
    cleanupFree: merged.cleanupFree,
    reuseProxy: merged.reuseProxy,
    registerCredentialOps: merged.registerCredentialOps,
    enableWsAndAudio: merged.enableWsAndAudio,
  }
}

export interface ResolvedTarget {
  extras: ImportExtras
  /** 新账号要绑定的代理 ID；不指定时为 undefined */
  proxyId?: string
  /** 用于日志的说明，不含地址和凭据 */
  description: string
}

export class ImportSettingsService {
  constructor(
    private readonly repo: Repository,
    private readonly sub2api: Sub2apiClient,
  ) {}

  get(): ImportSettings {
    return { ...DEFAULT_IMPORT_SETTINGS, ...(this.repo.getSetting<Partial<ImportSettings>>(SETTINGS_KEY) ?? {}) }
  }

  /** 保存前向 sub2api 核对分组和代理是否存在。sub2api 不可达时拒绝保存，避免存下无效引用。 */
  async save(input: unknown): Promise<ImportSettings> {
    const settings = normalizeSettings(input)
    if (settings.groupIds.length > 0) {
      const known = new Set((await this.sub2api.listGroups()).map((g) => g.id))
      const bad = settings.groupIds.filter((id) => !known.has(id))
      if (bad.length > 0) throw new SettingsError(`sub2api 中不存在这些分组：${bad.join('、')}`)
    }
    if (settings.proxyIds.length > 0) {
      const known = new Set((await this.sub2api.listProxies()).map((p) => p.id))
      const bad = settings.proxyIds.filter((id) => !known.has(id))
      if (bad.length > 0) throw new SettingsError(`sub2api 中不存在这些代理：${bad.join('、')}`)
    }
    this.repo.setSetting(SETTINGS_KEY, settings)
    this.repo.setSetting(CURSOR_KEY, 0)
    return settings
  }

  /**
   * 「按请求分散」模式下返回要写入账号的代理 ID（仅启用的）；其他模式返回 null。
   * 可用代理少于 2 个时抛出 SettingsError，避免悄悄退化成单代理。
   */
  async requestProxyIds(): Promise<string[]> {
    const s = this.get()
    if (s.proxyMode !== 'request') return []
    const enabled = new Set((await this.sub2api.listProxies()).filter((p) => p.enabled).map((p) => p.id))
    const ids = s.proxyIds.filter((id) => enabled.has(id))
    if (ids.length < 2) throw new SettingsError(`按请求分散需要至少 2 个启用的代理，当前只有 ${ids.length} 个可用`)
    return ids
  }

  /**
   * 为一个新账号随机选出写入的多代理：先放入账号已绑定的代理（若仍在可选池里），再随机补足到 REQUEST_PROXY_COUNT 个。
   * 池里不足 REQUEST_PROXY_COUNT 个时全部使用。
   */
  async pickRequestProxies(bound: string | null): Promise<string[]> {
    const pool = await this.requestProxyIds()
    const first = bound && pool.includes(bound) ? [bound] : []
    const rest = pool.filter((id) => !first.includes(id))
    for (let i = rest.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[rest[i], rest[j]] = [rest[j], rest[i]]
    }
    return [...first, ...rest].slice(0, REQUEST_PROXY_COUNT)
  }

  /**
   * 为一次导入决定分组、并发、优先级与账号代理。每个邮箱调用一次。
   * @param reuseProxyId 该邮箱在 sub2api 中已有账号绑定的代理 ID。开启「复用代理」且该代理仍启用时直接使用，不推进轮换游标。
   */
  async resolve(reuseProxyId?: string | null): Promise<ResolvedTarget> {
    const s = this.get()
    const extras: ImportExtras = {
      groupIds: s.groupIds,
      concurrency: s.concurrencyLimit,
      priority: s.priority,
      rateMultiplier: s.rateMultiplier,
    }
    const notes: string[] = []
    if (s.groupIds.length > 0) notes.push(`分组 ${s.groupIds.length} 个`)
    let proxyId: string | undefined
    let reused = false
    if (s.reuseProxy && reuseProxyId) {
      const hit = (await this.sub2api.listProxies()).find((p) => p.id === reuseProxyId)
      if (hit?.enabled) {
        proxyId = hit.id
        notes.push(`复用账号已有代理 ${hit.name}（${endpointOf(hit.endpoint)}）`)
        reused = true
      } else {
        notes.push(`账号已有代理${hit ? '已停用' : '已不存在'}，改按代理策略选择`)
      }
    }
    if (reused) {
      // 已复用，不再按策略选代理
    } else if (s.proxyMode === 'fixed') {
      proxyId = s.proxyIds[0]
      const hit = (await this.sub2api.listProxies()).find((p) => p.id === proxyId)
      notes.push(`固定代理 ${hit ? `${hit.name}（${endpointOf(hit.endpoint)}）` : proxyId}`)
    } else if (s.proxyMode === 'request') {
      // 账号仍绑定一个单代理（兜底，也供首次登记凭证运营使用）；按请求分散在导入完成后由 requestProxyIds 设置。
      const pool = await this.requestProxyIds()
      proxyId = pool[Math.floor(Math.random() * pool.length)]
      notes.push(`按请求分散，每个账号随机 ${REQUEST_PROXY_COUNT} 个代理`)
    } else if (s.proxyMode === 'rotate' || s.proxyMode === 'least_used') {
      const all = (await this.sub2api.listProxies()).filter((p) => p.enabled)
      const pool = s.proxyMode === 'rotate' && s.proxyIds.length > 0 ? all.filter((p) => s.proxyIds.includes(p.id)) : all
      if (pool.length === 0) throw new SettingsError('没有可用的启用代理，请检查导入配置')
      if (s.proxyMode === 'least_used') {
        const chosen = pool.reduce((a, b) => (b.accountCount < a.accountCount ? b : a))
        proxyId = chosen.id
        notes.push(`代理 ${chosen.name}（${endpointOf(chosen.endpoint)}，最少使用，已绑定 ${chosen.accountCount} 个账号）`)
      } else {
        const cursor = this.repo.getSetting<number>(CURSOR_KEY) ?? 0
        const chosen = pool[cursor % pool.length]
        this.repo.setSetting(CURSOR_KEY, (cursor + 1) % pool.length)
        proxyId = chosen.id
        notes.push(`代理 ${chosen.name}（${endpointOf(chosen.endpoint)}，轮换）`)
      }
    }
    return { extras, proxyId, description: notes.length ? notes.join('，') : '默认（不指定分组和代理）' }
  }
}
