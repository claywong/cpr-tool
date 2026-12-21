import { createServer, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config'
import { assertProxyUrl, proxiedFetch } from '../src/lib/proxy-fetch'

/**
 * 假 HTTP 代理：支持 CONNECT 隧道，并把隧道转发给本机的目标服务，记录收到的 CONNECT 目标。
 * undici 的 ProxyAgent 对 http 和 https 目标都用 CONNECT。
 */
function fakeProxy(target: { host: string; port: number }) {
  const seen: string[] = []
  const server: Server = createServer((_req, res) => res.writeHead(405).end())
  server.on('connect', (req, client) => {
    seen.push(`CONNECT ${req.url}`)
    const upstream = connect(target.port, target.host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.pipe(client)
      client.pipe(upstream)
    })
    upstream.on('error', () => client.destroy())
    client.on('error', () => upstream.destroy())
  })
  return new Promise<{ url: string; seen: string[]; close: () => Promise<void> }>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        seen,
        close: () => new Promise((r) => server.close(() => r())),
      }),
    ),
  )
}

/** 假目标服务：回显收到的方法、路径和 visitorid 头。 */
function fakeTarget() {
  const server: Server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ method: req.method, path: req.url, visitorid: req.headers.visitorid, body }))
    })
  })
  return new Promise<{ host: string; port: number; close: () => Promise<void> }>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        host: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
        close: () => new Promise((r) => server.close(() => r())),
      }),
    ),
  )
}

const closers: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()))
})

describe('SHOP_PROXY', () => {
  it('请求经代理发出：代理收到对目标主机的 CONNECT', async () => {
    const target = await fakeTarget()
    const proxy = await fakeProxy(target)
    closers.push(target.close, proxy.close)
    const r = await proxiedFetch(proxy.url)('http://shop.test:8080/shopApi/Shop/goodsList', {
      method: 'POST',
      headers: { visitorid: 'abc', 'content-type': 'application/json' },
      body: '{"current":1}',
    })
    expect(proxy.seen).toEqual(['CONNECT shop.test:8080'])
    expect(await r.json()).toEqual({ method: 'POST', path: '/shopApi/Shop/goodsList', visitorid: 'abc', body: '{"current":1}' })
  })

  it('代理不可用时请求失败，不会回退直连', async () => {
    const proxy = await fakeProxy({ host: '127.0.0.1', port: 1 })
    closers.push(proxy.close)
    await expect(proxiedFetch(proxy.url)('http://shop.test:8080/x')).rejects.toThrow()
    expect(proxy.seen).toEqual(['CONNECT shop.test:8080'])
  })

  it('只接受 http/https 代理，错误信息不回显地址和密码', () => {
    expect(() => assertProxyUrl('http://u:p@127.0.0.1:1')).not.toThrow()
    expect(() => assertProxyUrl('https://127.0.0.1:1')).not.toThrow()
    expect(() => assertProxyUrl('socks5://u:secret@127.0.0.1:1')).toThrow('只支持 http://')
    expect(() => assertProxyUrl('not a url secret')).toThrow('不是合法的 URL')
    try {
      assertProxyUrl('socks5://u:secret@127.0.0.1:1')
    } catch (e) {
      expect((e as Error).message).not.toContain('secret')
    }
  })

  it('配置：SHOP_PROXY 读入 restock.shopProxy，非法值启动即报错，留空则不设置', () => {
    const base = { sub2api_url: 'https://x', sub2api_adminkey: 'k', TOOL_SECRET: Buffer.alloc(32, 1).toString('base64') }
    expect(loadConfig({ ...base, SHOP_PROXY: ' http://127.0.0.1:18890 ' }).restock?.shopProxy).toBe('http://127.0.0.1:18890')
    expect(loadConfig({ ...base }).restock?.shopProxy).toBeUndefined()
    expect(loadConfig({ ...base, SHOP_PROXY: '  ' }).restock?.shopProxy).toBeUndefined()
    expect(() => loadConfig({ ...base, SHOP_PROXY: 'socks5://127.0.0.1:1' })).toThrow('只支持 http://')
  })
})
