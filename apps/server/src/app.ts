import { qualityScreenshot } from './lib/quality-screenshot'
import { Complainant } from './services/complaint'
import { Restock } from './services/restock'
import { Feishu } from './clients/feishu'
import { Shop, type SessionState } from './clients/ldxp-shop'
import { LogBuffer } from './lib/log'
import { registerRestockApi } from './routes/restock'
import fastifyStatic from '@fastify/static'
import Fastify, { type FastifyInstance } from 'fastify'
import { timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { AuthSiteRouter, type AuthSites } from './clients/auth-router'
import type { AuthSiteClient } from './clients/auth-site-client'
import { Sub2apiClient } from './clients/sub2api-client'
import type { AppConfig } from './config'
import { FieldCrypto } from './db/crypto'
import { Repository } from './db/repository'
import { registerApi } from './routes/api'
import { registerBoardApi } from './routes/board'
import { registerGuardApi } from './routes/guard'
import { GuardService } from './services/guard'
import { SafetyWatch } from './services/safety-watch'
import { ImportSettingsService } from './services/import-settings'
import { JobRunner } from './services/job-runner'
import { proxiedFetch } from './lib/proxy-fetch'
import { OpsBoardService } from './services/ops-board'

/**
 * 组装应用：Fastify 同时提供 /api/* 与前端静态文件（前后端一体化）。
 * @author wangzhong
 */
export interface BuiltApp {
  app: FastifyInstance
  repo: Repository
  runner: JobRunner
  guard: GuardService
  safety: SafetyWatch
  restock: Restock
}

export interface BuildOptions {
  config: AppConfig
  /** 单个客户端，或按「登录通道」设置切换的一组客户端 */
  authSite: AuthSiteClient | AuthSites
  sub2api?: Sub2apiClient
  /** 测试注入时钟 */
  now?: () => Date
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

export async function buildApp({ config, authSite, sub2api, now }: BuildOptions): Promise<BuiltApp> {
  const app = Fastify({ logger: { level: 'info', redact: ['req.headers.authorization', 'req.headers["x-api-key"]'] } })
  // 允许 Content-Type: application/json 但没有请求体（如 POST /api/guard/check、DELETE）。
  // Fastify 默认对这种请求返回 400 "Body cannot be empty"。
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (typeof body !== 'string' || body.trim() === '') return done(null, undefined)
    try {
      done(null, JSON.parse(body))
    } catch {
      const err = new Error('请求体不是合法 JSON') as Error & { statusCode: number }
      err.statusCode = 400
      done(err, undefined)
    }
  })
  const repo = new Repository(config.dbPath, new FieldCrypto(config.toolSecret))
  repo.recoverInterrupted()
  const client = sub2api ?? new Sub2apiClient(config.sub2apiUrl, config.sub2apiAdminKey)
  const importSettings = new ImportSettingsService(repo, client)
  const runner = new JobRunner(
    repo,
    client,
    'authorizeBatch' in authSite ? authSite : new AuthSiteRouter(authSite, () => importSettings.get().authProvider),
    { batchSize: config.batchSize, batchTimeoutMs: config.batchTimeoutMs, qualityWaitMs: config.qualityWaitMs },
    importSettings,
  )

  const feishu = new Feishu(config.restock ?? {})
  const guard = new GuardService(repo, client, runner, now, feishu.ready ? (text, id) => feishu.send(text, id) : undefined)
  const safety = new SafetyWatch(repo, client, now, feishu.ready ? (text, id) => feishu.send(text, id, undefined, '安全拦截告警') : undefined)

  // D10：设置 TOOL_TOKEN 后，所有 /api/* 要求令牌。读取顺序：X-Tool-Token 头、Bearer 头、?token=（SSE 用）。
  // 前置反向代理可能占用 Authorization 头做 Basic Auth，所以只接受 Bearer 形式，Basic 等其他方案忽略。
  if (config.toolToken) {
    const expected = config.toolToken
    app.addHook('onRequest', async (req, reply) => {
      if (!req.url.startsWith('/api/')) return
      const custom = req.headers['x-tool-token']
      const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]
      const query = new URL(req.url, 'http://x').searchParams.get('token')
      const given = (Array.isArray(custom) ? custom[0] : custom) ?? bearer ?? query ?? ''
      if (!safeEqual(given, expected)) {
        return reply.code(401).send({ code: 40101, message: '未授权', data: null })
      }
    })
  }

  registerApi(app, { repo, sub2api: client, runner, importSettings })
  const logs = new LogBuffer()
  const shopProxy = config.restock?.shopProxy
  if (shopProxy) app.log.info({ module: 'shop' }, '店铺请求经 SHOP_PROXY 代理出站')
  const shop = new Shop(
    shopProxy ? proxiedFetch(shopProxy) : fetch,
    1000,
    config.restock?.queryPassword,
    config.restock?.contact,
    undefined,
    undefined,
    logs.wrap(app.log.child({ module: 'shop' }), 'shop'),
    { load: () => repo.getShopSession<SessionState>(), save: (state) => repo.setShopSession(state) },
    config.restock?.captchaKey,
  )
  // 旧订单导入的账号补上订单号，只补还没有订单号的账号。
  for (const o of repo.purchases<{ trade?: string; local?: number[] }>(true)) if (o.trade && o.local?.length) repo.backfillOrderNo(o.local, o.trade)
  const { complaintEmail, complaintPassword } = config.restock ?? {}
  const complainant =
    complaintEmail && complaintPassword
      ? new Complainant(client, shop, { email: complaintEmail, password: complaintPassword }, qualityScreenshot(config.sub2apiUrl, config.sub2apiAdminKey), logs.wrap(app.log.child({ module: 'complaint' }), 'complaint'))
      : undefined
  const restock = new Restock(repo, client, runner, shop, feishu, config.restock?.contact ?? '', logs.wrap(app.log.child({ module: 'restock' }), 'restock'), guard, complainant)
  registerRestockApi(app, restock, logs)
  registerGuardApi(app, guard, safety, repo)
  registerBoardApi(app, new OpsBoardService(client))

  if (existsSync(config.publicDir)) {
    await app.register(fastifyStatic, { root: config.publicDir })
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.sendFile('index.html')
      return reply.code(404).send({ code: 40401, message: '接口不存在', data: null })
    })
  }

  app.addHook('onClose', async () => {
    guard.stop()
    safety.stop()
    await restock.stop()
    repo.close()
  })
  return { app, repo, runner, guard, safety, restock }
}
