import { scrub } from '../lib/mask'
import type { AuthInput, AuthOptions, AuthResult, AuthSiteClient } from './auth-site-client'

/**
 * 登录通道：
 * - convert：转换站（GPTAuthBridge）「协议登录」，支持代理池，一个邮箱导出全部工作空间。
 * - session：Session Studio「失效重登」，用站点自己的出口，一次登录只返回一个工作空间。
 * 当前通道是转换站时，报 Turnstile 失败的账号自动改用 Session Studio 再授权一次。
 * @author wangzhong
 */
export type AuthProvider = 'convert' | 'session'
export const AUTH_PROVIDERS: AuthProvider[] = ['convert', 'session']
export type AuthSites = Record<AuthProvider, AuthSiteClient>

const TURNSTILE = /Turnstile/i

/** 每批授权前读取当前选择的通道，所以切换通道不需要重启。 */
export class AuthSiteRouter implements AuthSiteClient {
  constructor(
    private readonly sites: AuthSites,
    private readonly current: () => AuthProvider,
  ) {}

  async authorizeBatch(accounts: AuthInput[], opts: AuthOptions): Promise<AuthResult[]> {
    const provider = this.current()
    const results = await this.sites[provider].authorizeBatch(accounts, opts)
    return provider === 'convert' ? this.fallbackOnTurnstile(accounts, results, opts) : results
  }

  /** 只重做报 Turnstile 的账号；Session Studio 也失败时，错误里保留两边的原因。 */
  private async fallbackOnTurnstile(accounts: AuthInput[], results: AuthResult[], opts: AuthOptions): Promise<AuthResult[]> {
    const blocked = new Map(
      results
        .filter((r) => r.status === 'failed' && TURNSTILE.test(r.errorMessage ?? ''))
        .map((r) => [r.email.toLowerCase(), r]),
    )
    const again = accounts.filter((a) => blocked.has(a.email.toLowerCase()))
    if (again.length === 0) return results
    for (const a of again) opts.onProgress?.(a.email, '转换站 Turnstile 失败，改用 Session Studio')

    let fallback: AuthResult[] = []
    let crashed = ''
    try {
      fallback = await this.sites.session.authorizeBatch(again, opts)
    } catch (e) {
      // 不向外抛：同批其他账号的授权结果必须保留
      crashed = scrub(e instanceof Error ? e.message : String(e), again.flatMap((a) => [a.password, a.mfaSecret]))
    }
    const byEmail = new Map(fallback.map((r) => [r.email.toLowerCase(), r]))
    return results.map((r) => {
      const email = r.email.toLowerCase()
      if (!blocked.has(email)) return r
      const next = byEmail.get(email)
      if (next?.status === 'success') return next
      const reason = next?.errorMessage ?? (crashed || '没有返回结果')
      return { ...r, errorMessage: `${r.errorMessage}；Session Studio：${reason}` }
    })
  }
}
