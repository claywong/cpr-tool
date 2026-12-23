import type { FastifyInstance } from 'fastify'
import type { LogBuffer } from '../lib/log'
import type { Restock, Settings } from '../services/restock'

export function registerRestockApi(app: FastifyInstance, service: Restock, logs?: LogBuffer) {
  const view = () => ({ code: 200, message: 'OK', data: service.view() })
  app.get('/api/restock/sources', async (_, reply) => {
    try {
      return { code: 200, message: 'OK', data: await service.sources() }
    } catch {
      return reply.code(502).send({ code: 50201, message: '加载质量计划失败', data: null })
    }
  })
  app.get('/api/restock/logs', async (_, reply) => {
    reply.header('Cache-Control', 'no-store')
    return { code: 200, message: 'OK', data: logs?.list() ?? [] }
  })
  app.post<{ Body: { url: string } }>('/api/restock/shops/inspect', async (req, reply) => {
    try {
      return { code: 200, message: 'OK', data: await service.inspectShop(String(req.body?.url ?? '')) }
    } catch (e) {
      return reply.code(400).send({ code: 40002, message: e instanceof Error ? e.message : '店铺读取失败', data: null })
    }
  })
  app.get('/api/restock', async (_, reply) => {
    reply.header('Cache-Control', 'no-store')
    return view()
  })
  app.put<{ Body: Settings }>('/api/restock', async (req, reply) => {
    try {
      service.save(req.body)
      return view()
    } catch (e) {
      return reply
        .code(400)
        .send({ code: 40001, message: e instanceof TypeError ? '策略格式错误' : (e as Error).message, data: null })
    }
  })
  app.post<{ Body: { rule: Settings['rules'][number]; budget: number } }>('/api/restock/preview', async (req, reply) => {
    try {
      return { code: 200, message: 'OK', data: await service.preview(req.body.rule, req.body.budget) }
    } catch (e) {
      const message =
        e instanceof Error &&
        [
          '质量数据过期',
          '质量数据不完整',
          '并发数据不完整',
          '监控未启用',
          '分组不可用',
          '分组、数量、计划或单价无效',
          '时间段无效',
          '单账号最大并发无效',
        ].includes(e.message)
          ? e.message
          : '请检查分组配置、监控数据和店铺连接'
      return reply.code(400).send({ code: 40001, message: '试算失败，' + message, data: null })
    }
  })
  app.post('/api/restock/scan', async (_, reply) => {
    try {
      await service.scan()
      return view()
    } catch {
      return reply.code(502).send({ code: 50201, message: '店铺扫描失败，请检查网络或店铺访问验证', data: null })
    }
  })
  app.post('/api/restock/check', async () => {
    await service.tick()
    return view()
  })
  app.post<{ Body: { group: string } }>('/api/restock/force', async (req, reply) => {
    try {
      await service.forceBuy(String(req.body?.group ?? ''))
      return view()
    } catch (e) {
      return reply.code(409).send({ code: 40903, message: e instanceof Error ? e.message : '强制补货失败', data: null })
    }
  })
  app.post<{ Params: { id: string } }>('/api/restock/orders/:id/close', async (req, reply) => {
    try {
      service.close(req.params.id)
      return view()
    } catch {
      return reply.code(409).send({ code: 40901, message: '检查中或订单状态不允许关闭', data: null })
    }
  })
  app.post<{ Params: { id: string } }>('/api/restock/orders/:id/resume', async (req, reply) => {
    try {
      service.resume(req.params.id)
      return view()
    } catch {
      return reply.code(409).send({ code: 40902, message: '检查中或订单状态不允许恢复自动取货', data: null })
    }
  })
}
