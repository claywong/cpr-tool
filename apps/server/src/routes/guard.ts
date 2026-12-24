import type { FastifyInstance } from 'fastify'
import type { Repository } from '../db/repository'
import { GuardSettingsError, type GuardService } from '../services/guard'
import { SafetySettingsError, type SafetyWatch } from '../services/safety-watch'

/**
 * 守护相关接口。响应沿用 { code, message, data } 信封。
 * @author wangzhong
 */
export function registerGuardApi(app: FastifyInstance, guard: GuardService, safety: SafetyWatch, repo: Repository): void {
  app.get('/api/guard', async () => ({
    code: 200, message: 'OK',
    data: {
      settings: guard.getSettings(), status: guard.status(), events: repo.listGuardEvents(100),
      safety: { settings: safety.getSettings(), ...safety.status() },
    },
  }))

  app.put('/api/guard', async (req, reply) => {
    try {
      return { code: 200, message: 'OK', data: guard.saveSettings(req.body) }
    } catch (e) {
      if (e instanceof GuardSettingsError) return reply.code(400).send({ code: 40001, message: e.message, data: null })
      throw e
    }
  })

  app.put('/api/guard/safety', async (req, reply) => {
    try {
      return { code: 200, message: 'OK', data: safety.saveSettings(req.body) }
    } catch (e) {
      if (e instanceof SafetySettingsError) return reply.code(400).send({ code: 40001, message: e.message, data: null })
      throw e
    }
  })

  /** 立即检查一轮：干跑模式只记录，自动模式会真实触发重新导入。 */
  app.post('/api/guard/check', async (_req, reply) => {
    try {
      return { code: 200, message: 'OK', data: await guard.tick() }
    } catch (e) {
      return reply.code(502).send({ code: 50201, message: e instanceof Error ? e.message : '检查失败', data: null })
    }
  })
}
