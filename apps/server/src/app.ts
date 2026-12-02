import fastifyStatic from '@fastify/static'
import Fastify, { type FastifyInstance } from 'fastify'
import { timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { AuthSiteClient } from './clients/auth-site-client'
import { CprClient } from './clients/cpr-client'
import type { AppConfig } from './config'
import { FieldCrypto } from './db/crypto'
import { Repository } from './db/repository'
import { registerApi } from './routes/api'
import { ImportSettingsService } from './services/import-settings'
import { JobRunner } from './services/job-runner'

/**
 * 组装应用：Fastify 同时提供 /api/* 与前端静态文件（前后端一体化）。
 * @author wangzhong
 */
export interface BuiltApp {
  app: FastifyInstance
  repo: Repository
  runner: JobRunner
}

export interface BuildOptions {
  config: AppConfig
  authSite: AuthSiteClient
  cpr?: CprClient
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

export async function buildApp({ config, authSite, cpr }: BuildOptions): Promise<BuiltApp> {
  const app = Fastify({ logger: { level: 'info', redact: ['req.headers.authorization', 'req.headers["x-api-key"]'] } })
  const repo = new Repository(config.dbPath, new FieldCrypto(config.toolSecret))
  repo.recoverInterrupted()
  const cprClient = cpr ?? new CprClient(config.cprUrl, config.cprAdminKey)
  const importSettings = new ImportSettingsService(repo, cprClient)
  const runner = new JobRunner(
    repo,
    cprClient,
    authSite,
    { batchSize: config.batchSize, batchTimeoutMs: config.batchTimeoutMs },
    importSettings,
  )

  // D10：设置 TOOL_TOKEN 后，所有 /api/* 要求 Bearer 令牌（SSE 可用 ?token=）。
  if (config.toolToken) {
    const expected = config.toolToken
    app.addHook('onRequest', async (req, reply) => {
      if (!req.url.startsWith('/api/')) return
      const header = req.headers.authorization?.replace(/^Bearer\s+/i, '')
      const query = new URL(req.url, 'http://x').searchParams.get('token')
      const given = header ?? query ?? ''
      if (!safeEqual(given, expected)) {
        return reply.code(401).send({ code: 40101, message: '未授权', data: null })
      }
    })
  }

  registerApi(app, { repo, cpr: cprClient, runner, importSettings })

  if (existsSync(config.publicDir)) {
    await app.register(fastifyStatic, { root: config.publicDir })
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.sendFile('index.html')
      return reply.code(404).send({ code: 40401, message: '接口不存在', data: null })
    })
  }

  app.addHook('onClose', async () => repo.close())
  return { app, repo, runner }
}
