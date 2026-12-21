import { ProxyAgent, fetch as undiciFetch } from 'undici'

/**
 * 返回经 HTTP(S) 代理出站的 fetch。只用于店铺请求，其他出站请求不受影响。
 * 代理地址可能含账号密码，不得写入日志。
 * @author wangzhong
 */
export function proxiedFetch(proxyUrl: string): typeof fetch {
  assertProxyUrl(proxyUrl)
  const dispatcher = new ProxyAgent(proxyUrl)
  return ((input: unknown, init?: Record<string, unknown>) =>
    undiciFetch(input as Parameters<typeof undiciFetch>[0], { ...init, dispatcher } as Parameters<typeof undiciFetch>[1])) as unknown as typeof fetch
}

/** 只接受 http:// 或 https:// 代理；错误信息不回显地址，避免泄露密码。 */
export function assertProxyUrl(raw: string): void {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw Error('SHOP_PROXY 不是合法的 URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw Error('SHOP_PROXY 只支持 http:// 或 https:// 代理')
}
