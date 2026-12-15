import type { AuthInput, AuthOptions, AuthResult, AuthSiteClient } from './auth-site-client'

/**
 * 登录通道：
 * - convert：转换站（GPTAuthBridge）「协议登录」，支持代理池，一个邮箱导出全部工作空间。
 * - session：Session Studio「失效重登」，用站点自己的出口，一次登录只返回一个工作空间。
 * @author wangzhong
 */
export type AuthProvider = 'convert' | 'session'
export const AUTH_PROVIDERS: AuthProvider[] = ['convert', 'session']
export type AuthSites = Record<AuthProvider, AuthSiteClient>

/** 每批授权前读取当前选择的通道，所以切换通道不需要重启。 */
export class AuthSiteRouter implements AuthSiteClient {
  constructor(
    private readonly sites: AuthSites,
    private readonly current: () => AuthProvider,
  ) {}

  authorizeBatch(accounts: AuthInput[], opts: AuthOptions): Promise<AuthResult[]> {
    return this.sites[this.current()].authorizeBatch(accounts, opts)
  }
}
