import type { Sub2apiClient } from '../clients/sub2api-client'
import { scrub } from '../lib/mask'
import { accountIdsOf, assembleBoard, type BoardPart, type BoardRange, type OpsBoard } from '../lib/ops-board-model'

/**
 * 运维看板：读取 sub2api 的只读接口，整理成一份看板数据。
 * - 第一轮并行读取概览、并发、用户并发、可用性、阈值、账号分组归属；第二轮按账号读取性能。
 * - 概览快照由 sub2api 按平台过滤；并发与可用性读全部平台，由看板过滤（这样才能列出可选平台）。
 * - 同一时间范围与平台的结果缓存 cacheMs，多个页面同时刷新时只请求一次 sub2api。
 * - 同一时间范围与平台同时只有一个请求在途，避免 sub2api 变慢时请求堆积。
 * - 某个接口失败只影响看板的对应部分。
 * @author wangzhong
 */
type BoardClient = Pick<Sub2apiClient, 'getOps' | 'listAccountGroups' | 'getAccountPerformance'>
type FirstPart = Exclude<BoardPart, 'performance'>

const PART_LOADERS: Record<FirstPart, (c: BoardClient, range: BoardRange, platform: string) => Promise<unknown>> = {
  snapshot: (c, range, platform) =>
    c.getOps(`dashboard/snapshot-v2?time_range=${range}${platform ? `&platform=${encodeURIComponent(platform)}` : ''}`),
  concurrency: (c) => c.getOps('concurrency'),
  users: (c) => c.getOps('user-concurrency'),
  availability: (c) => c.getOps('account-availability'),
  thresholds: (c) => c.getOps('settings/metric-thresholds'),
  accountGroups: (c) => c.listAccountGroups(),
}
const PARTS = Object.keys(PART_LOADERS) as FirstPart[]
const DEFAULT_CACHE_MS = 5_000

const errText = (e: unknown): string => scrub(e instanceof Error ? e.message : String(e))

export class OpsBoardService {
  private readonly cache = new Map<string, { at: number; board: OpsBoard }>()
  private readonly inflight = new Map<string, Promise<OpsBoard>>()

  constructor(
    private readonly client: BoardClient,
    private readonly now: () => number = Date.now,
    private readonly cacheMs: number = DEFAULT_CACHE_MS,
  ) {}

  /** platform 为空字符串表示全部平台。 */
  async get(range: BoardRange, platform = ''): Promise<OpsBoard> {
    const key = `${range}|${platform}`
    const hit = this.cache.get(key)
    if (hit && this.now() - hit.at < this.cacheMs) return hit.board
    const running = this.inflight.get(key)
    if (running) return running
    const task = this.load(range, platform)
      .then((board) => {
        this.cache.set(key, { at: this.now(), board })
        return board
      })
      .finally(() => this.inflight.delete(key))
    this.inflight.set(key, task)
    return task
  }

  private async load(range: BoardRange, platform: string): Promise<OpsBoard> {
    const settled = await Promise.allSettled(PARTS.map((p) => PART_LOADERS[p](this.client, range, platform)))
    const data: Partial<Record<BoardPart, unknown>> = {}
    const errors: Record<string, string> = {}
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') data[PARTS[i]] = r.value
      else errors[PARTS[i]] = errText(r.reason)
    })
    await this.loadPerformance(data, errors, platform)
    return assembleBoard(range, platform, data, errors, this.now())
  }

  /** 账号性能依赖并发数据里的账号列表；并发读取失败时跳过。 */
  private async loadPerformance(data: Partial<Record<BoardPart, unknown>>, errors: Record<string, string>, platform: string): Promise<void> {
    if (data.concurrency === undefined) return
    const ids = accountIdsOf(data.concurrency, platform)
    if (ids.length === 0) {
      data.performance = new Map()
      return
    }
    try {
      data.performance = await this.client.getAccountPerformance(ids)
    } catch (e) {
      errors.performance = errText(e)
    }
  }
}
