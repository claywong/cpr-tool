import type { FastifyInstance } from 'fastify'
import { BOARD_RANGES, isBoardRange, isPlatformFilter } from '../lib/ops-board-model'
import type { OpsBoardService } from '../services/ops-board'

/**
 * 运维看板接口（只读）。响应沿用 { code, message, data } 信封。
 * GET /api/board?range=1h&platform=openai；platform 缺省或为空表示全部平台。
 * @author wangzhong
 */
export function registerBoardApi(app: FastifyInstance, board: OpsBoardService): void {
  app.get('/api/board', async (req, reply) => {
    const q = req.query as { range?: string; platform?: string }
    const range = q.range ?? '1h'
    const platform = q.platform ?? ''
    if (!isBoardRange(range)) {
      return reply.code(400).send({ code: 40001, message: `range 只能是 ${BOARD_RANGES.join(' / ')}`, data: null })
    }
    if (!isPlatformFilter(platform)) {
      return reply.code(400).send({ code: 40002, message: 'platform 只能包含小写字母、数字、下划线、短横线', data: null })
    }
    return { code: 200, message: 'OK', data: await board.get(range, platform) }
  })
}
