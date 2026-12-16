import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp, type BuiltApp } from '../src/app'
import { Sub2apiClient } from '../src/clients/sub2api-client'
import type { AppConfig } from '../src/config'
import {
  type AccountState, accountIdsOf, assembleBoard, onlyPlatform, toAccountStates, toAvailability, toConcurrency, toTrend,
} from '../src/lib/ops-board-model'
import { OpsBoardService } from '../src/services/ops-board'
import { stubAuthSite } from './fake-auth-site'
import { startFakeSub2api, type FakeSub2api } from './fake-sub2api'

/**
 * 运维看板：原始数据整理、缓存与在途合并、部分失败、HTTP 接口。
 * 样例的字段结构取自 sub2api 运维接口的真实返回，数值全部是占位数据。
 * @author wangzhong
 */
const NOW = Date.parse('2026-12-15T08:00:00Z')
const iso = (offsetSec: number): string => new Date(NOW + offsetSec * 1000).toISOString()

const snapshot = {
  generated_at: iso(0),
  overview: {
    start_time: iso(-3600), end_time: iso(0), health_score: 88,
    system_metrics: {
      created_at: iso(-60), cpu_usage_percent: 40, memory_usage_percent: 20, db_ok: true, redis_ok: false,
      db_conn_active: 3, db_max_open_conns: 50, goroutine_count: 700, concurrency_queue_depth: 2,
    },
    job_heartbeats: [
      { job_name: 'ops_cleanup', last_run_at: iso(-600), last_success_at: iso(-600), last_error_at: null, last_error: null, last_result: 'ok' },
      { job_name: 'ops_metrics_collector', last_run_at: iso(-60), last_success_at: iso(-3600), last_error_at: iso(-60), last_error: 'redis timeout', last_result: null },
    ],
    success_count: 990, error_count_total: 10, business_limited_count: 4, error_count_sla: 6,
    request_count_total: 1000, request_count_sla: 996, token_consumed: 123456,
    sla: 0.994, error_rate: 0.006, upstream_error_rate: 0.01,
    upstream_error_count_excl_429_529: 5, upstream_429_count: 3, upstream_529_count: 0,
    qps: { current: 5.4, peak: 7.3, avg: 5.1 }, tps: { current: 900, peak: 1200, avg: 800 },
    duration: { p50_ms: 6500, p90_ms: 23000, p95_ms: 37000, p99_ms: 95000, avg_ms: 12000, max_ms: 500000 },
    ttft: { p50_ms: 3500, p90_ms: 9900, p95_ms: 12000, p99_ms: 30000, avg_ms: 5100, max_ms: 190000 },
  },
  throughput_trend: {
    bucket: '1m',
    points: [
      { bucket_start: iso(-120), request_count: 50, token_consumed: 5000, qps: 0.8, tps: 83 },
      { bucket_start: iso(-180), request_count: 40, token_consumed: 4000, qps: 0.7, tps: 66 },
    ],
    by_platform: [
      { platform: 'openai', request_count: 300, token_consumed: 30 },
      { platform: 'anthropic', request_count: 700, token_consumed: 70 },
    ],
  },
  error_trend: {
    bucket: '1m',
    points: [
      { bucket_start: iso(-120), error_count_sla: 2, business_limited_count: 1, upstream_429_count: 1, upstream_error_count_excl_429_529: 0 },
      { bucket_start: iso(-60), error_count_sla: 1, business_limited_count: 0, upstream_429_count: 0, upstream_error_count_excl_429_529: 4 },
    ],
  },
}

const concurrency = {
  enabled: true,
  platform: {
    anthropic: { platform: 'anthropic', current_in_use: 35, max_capacity: 100, waiting_in_queue: 0 },
    openai: { platform: 'openai', current_in_use: 15, max_capacity: 25, waiting_in_queue: 3 },
  },
  group: { 2: { group_id: 2, group_name: 'codex', platform: 'openai', current_in_use: 15, max_capacity: 25, waiting_in_queue: 3 } },
  account: {
    1: { account_id: 1, account_name: 'a-idle', platform: 'openai', group_name: 'codex', current_in_use: 0, max_capacity: 10, waiting_in_queue: 0 },
    2: { account_id: 2, account_name: 'b-full', platform: 'openai', group_name: 'codex', current_in_use: 10, max_capacity: 10, waiting_in_queue: 0 },
    3: { account_id: 3, account_name: 'c-queue', platform: 'openai', group_name: 'codex', current_in_use: 5, max_capacity: 5, waiting_in_queue: 3 },
    4: { account_id: 4, account_name: 'd-aws', platform: 'anthropic', group_name: 'aws', current_in_use: 35, max_capacity: 100, waiting_in_queue: 0 },
  },
}
const g = (id: string, name: string, platform = 'openai') => ({ id, name, platform })

const users = {
  enabled: true,
  user: { 2: { user_id: 2, user_email: 'u@example.com', username: 'alice', current_in_use: 55, max_capacity: 100, waiting_in_queue: 1 } },
}

const acc = (id: number, name: string, extra: Record<string, unknown>) => ({
  account_id: id, account_name: name, platform: 'openai', group_id: 2, group_name: 'codex', status: 'active',
  is_available: false, is_rate_limited: false, is_overloaded: false, has_error: false, error_message: '', ...extra,
})
const availability = {
  enabled: true,
  platform: { openai: { platform: 'openai', total_accounts: 7, available_count: 1, rate_limit_count: 1, error_count: 1 } },
  group: {},
  account: {
    1: acc(1, 'ok', { is_available: true }),
    2: acc(2, 'paused', {}),
    3: acc(3, 'err', { status: 'error', has_error: true, error_message: 'token expired' }),
    4: acc(4, 'rl', { is_rate_limited: true, rate_limit_reset_at: iso(120), rate_limit_remaining_sec: 120 }),
    5: acc(5, 'ovl', { is_overloaded: true, overload_until: iso(30) }),
    6: acc(6, 'temp', { temp_unschedulable_until: iso(60) }),
    7: acc(7, 'off', { status: 'inactive' }),
  },
}

const thresholds = { sla_percent_min: 99.5, ttft_p99_ms_max: 6000, request_error_rate_percent_max: 5, upstream_error_rate_percent_max: 5 }

describe('看板数据整理', () => {
  it('并发：可用并发只计可用账号，负载按可用并发计算；分组按账号的全部归属汇总', () => {
    const states = new Map<string, AccountState>([['1', 'available'], ['2', 'paused'], ['3', 'available'], ['4', 'available']])
    const groups = new Map([['1', [g('2', 'codex')]], ['2', [g('2', 'codex')]], ['3', [g('2', 'codex'), g('9', 'extra')]], ['4', [g('4', 'aws', 'anthropic')]]])
    const c = toConcurrency(concurrency, states, groups)!
    expect(c.total).toMatchObject({ inUse: 50, capacity: 125, availableCapacity: 115, waiting: 3 })
    expect(c.accounts.map((a) => a.name)).toEqual(['c-queue', 'b-full', 'd-aws', 'a-idle'])
    // 暂停的 b-full 不计入可用并发；账号行的负载按自己的并发上限计算
    expect(c.accounts.find((a) => a.name === 'b-full')).toMatchObject({ state: 'paused', availableCapacity: 0, loadPct: 100 })
    expect(c.accounts.find((a) => a.name === 'c-queue')?.group).toBe('codex、extra')
    expect(c.platforms.find((p) => p.name === 'openai')).toMatchObject({ inUse: 15, capacity: 25, availableCapacity: 15, waiting: 3, loadPct: 100 })
    const byName = Object.fromEntries(c.groups.map((x) => [x.name, x]))
    expect(byName.codex).toMatchObject({ capacity: 25, availableCapacity: 15, inUse: 15 })
    expect(byName.extra).toMatchObject({ capacity: 5, availableCapacity: 5, waiting: 3 })
    expect(byName.aws).toMatchObject({ platform: 'anthropic', capacity: 100, availableCapacity: 100, loadPct: 35 })
  })

  it('并发：可用并发为 0 但仍有占用时负载按 100% 计', () => {
    const c = toConcurrency(concurrency, new Map([['2', 'paused' as AccountState]]), null)!
    expect(c.platforms.find((p) => p.name === 'openai')).toMatchObject({ availableCapacity: 0, loadPct: 100 })
  })

  it('并发：缺少可用性数据时可用并发为 null、负载按配置并发计算；缺少分组归属时退回 sub2api 的分组数据', () => {
    const c = toConcurrency(concurrency, null, null)!
    expect(c.total).toMatchObject({ capacity: 125, availableCapacity: null, loadPct: 40 })
    expect(c.groups).toHaveLength(1)
    expect(c.groups[0]).toMatchObject({ name: 'codex', capacity: 25, availableCapacity: null })
  })

  it('并发：监控关闭时 enabled 为 false；没有返回时为 null', () => {
    expect(toConcurrency({ enabled: false, platform: {}, group: {}, account: {} }, null, null)?.enabled).toBe(false)
    expect(toConcurrency(undefined, null, null)).toBeNull()
  })

  it('账号状态：实时监控关闭时返回 null', () => {
    expect(toAccountStates({ enabled: false, account: {} }, NOW)).toBeNull()
    expect(toAccountStates(availability, NOW)?.get('2')).toBe('paused')
  })

  it('可用性：逐个账号给出不可用原因，其余不可用数 = 总数 − 可用 − 限流 − 错误', () => {
    const a = toAvailability(availability, NOW)!
    expect(a.platforms[0]).toMatchObject({ total: 7, available: 1, rateLimited: 1, error: 1, other: 4 })
    const reasons = Object.fromEntries(a.unavailable.map((u) => [u.name, u.reason]))
    expect(reasons).toEqual({
      err: 'error', rl: 'rate_limited', ovl: 'overloaded', temp: 'temp_unschedulable', off: 'inactive', paused: 'paused',
    })
    expect(a.unavailable.map((u) => u.reason)[0]).toBe('error')
    const byName = Object.fromEntries(a.unavailable.map((u) => [u.name, u]))
    expect(byName.rl.remainingSec).toBe(120)
    expect(byName.ovl.remainingSec).toBe(30)
    expect(byName.temp.remainingSec).toBe(60)
  })

  it('临时不可调度已过期的 active 账号判为暂停调度', () => {
    const a = toAvailability({ enabled: true, platform: {}, account: { 9: acc(9, 'x', { temp_unschedulable_until: iso(-5) }) } }, NOW)!
    expect(a.unavailable[0].reason).toBe('paused')
  })

  it('趋势：按时间合并吞吐与错误，缺少的一边按 0 计，按时间升序', () => {
    const t = toTrend(snapshot.throughput_trend, snapshot.error_trend)
    expect(t.map((p) => p.t)).toEqual([iso(-180), iso(-120), iso(-60)])
    expect(t[1]).toMatchObject({ requests: 50, errorsSla: 2, upstream429: 1 })
    expect(t[2]).toMatchObject({ requests: 0, upstreamOther: 4 })
  })

  it('趋势：去掉还没结束的时间段', () => {
    const open = {
      ...snapshot,
      error_trend: { bucket: '1m', points: [...snapshot.error_trend.points, { bucket_start: iso(-30), error_count_sla: 9 }] },
    }
    const b = assembleBoard('1h', '', { snapshot: open }, {}, NOW)
    expect(b.trend.map((p) => p.t)).toEqual([iso(-180), iso(-120), iso(-60)])
  })

  it('完整看板：概览、系统、后台任务、阈值', () => {
    const b = assembleBoard('1h', '', { snapshot, concurrency, users, availability, thresholds }, {}, NOW)
    expect(b.overview).toMatchObject({ healthScore: 88, requestTotal: 1000, sla: 0.994, upstream429: 3 })
    expect(b.overview?.ttft.p99).toBe(30000)
    expect(b.system).toMatchObject({ redisOk: false, queueDepth: 2 })
    expect(b.jobs.map((j) => [j.name, j.failing])).toEqual([['ops_cleanup', false], ['ops_metrics_collector', true]])
    expect(b.byPlatform.map((p) => p.platform)).toEqual(['anthropic', 'openai'])
    expect(b.users?.total).toMatchObject({ inUse: 55, waiting: 1 })
    expect(b.thresholds).toEqual({ slaPercentMin: 99.5, ttftP99MsMax: 6000, errorRatePercentMax: 5, upstreamErrorRatePercentMax: 5 })
    expect(b.platforms).toEqual(['anthropic', 'openai'])
    expect(b.performance).toBeNull()
  })

  it('按平台：并发、可用性只保留该平台；可选平台列表不受影响', () => {
    const b = assembleBoard('1h', 'anthropic', { concurrency, availability }, {}, NOW)
    expect(b.platform).toBe('anthropic')
    expect(b.platforms).toEqual(['anthropic', 'openai'])
    expect(b.concurrency?.accounts.map((a) => a.name)).toEqual(['d-aws'])
    expect(b.concurrency?.platforms.map((p) => p.name)).toEqual(['anthropic'])
    expect(b.concurrency?.total).toMatchObject({ inUse: 35, capacity: 100 })
    expect(b.availability?.platforms).toEqual([])
    expect(b.availability?.unavailable).toEqual([])
    expect(accountIdsOf(concurrency, 'openai')).toEqual(['1', '2', '3'])
    expect(onlyPlatform(undefined, 'openai')).toBeUndefined()
  })

  it('账号性能：以并发数据的账号为准合并，上游失败多的在前；任一账号窗口不完整即标为不完整', () => {
    const perf = new Map<string, Record<string, unknown>>([
      ['1', {
        account_id: 1, avg_tps: 21.7, tps_samples: 1760, avg_ttft_ms: 5512, ttft_samples: 1742, avg_cache_percent: 80,
        window_start: iso(-3600), window_end: iso(0), statistics_status: 'ready', statistics_updated_at: iso(-30),
        upstream_error: { failures: 2, total: 1788, percent: 0.11, rate_limited: 0, window_complete: true },
      }],
      ['2', {
        // sub2api 缓存里还没有：TTFT、速度为空，状态 pending；上游错误是实时值
        account_id: 2, avg_tps: null, avg_ttft_ms: null, statistics_status: 'pending',
        upstream_error: { failures: 0, total: 40, percent: 0, rate_limited: 0, window_complete: true },
      }],
      ['3', {
        account_id: 3, avg_tps: 14.6, tps_samples: 343, avg_ttft_ms: 12190, ttft_samples: 265, paused: true, reason: 'tps',
        upstream_error: { failures: 133, total: 1177, percent: 11.3, rate_limited: 131, window_complete: false },
      }],
    ])
    const b = assembleBoard('1h', 'openai', { concurrency, availability, performance: perf }, {}, NOW)
    const p = b.performance!
    expect(p.windowStart).toBe(iso(-3600))
    expect(p.upstreamWindowComplete).toBe(false)
    expect(p.rows.map((r) => r.name)).toEqual(['c-queue', 'a-idle', 'b-full'])
    expect(p.rows[0]).toMatchObject({
      upstreamFailures: 133, upstreamTotal: 1177, upstreamRateLimited: 131, upstreamPercent: 11.3,
      ttftMs: 12190, tps: 14.6, perfPaused: true, perfReason: 'tps', state: 'error', statisticsStatus: '',
      inUse: 5, capacity: 5, waiting: 3,
    })
    expect(p.rows[1]).toMatchObject({ statisticsStatus: 'ready', statisticsAt: iso(-30) })
    expect(p.rows[2]).toMatchObject({ inUse: 10, capacity: 10, upstreamTotal: 40, ttftMs: null, tps: null, statisticsStatus: 'pending' })
  })
})

describe('看板服务：缓存与在途合并', () => {
  const fakeClient = () => {
    const calls: string[] = []
    let release: () => void = () => undefined
    const gate = { promise: Promise.resolve() }
    return {
      calls,
      hold() { gate.promise = new Promise<void>((r) => (release = r)) },
      release: () => release(),
      client: {
        getOps: async (path: string) => {
          calls.push(path)
          await gate.promise
          return {}
        },
        listAccountGroups: async () => {
          calls.push('accounts')
          await gate.promise
          return new Map()
        },
        getAccountPerformance: async () => {
          calls.push('performance')
          return new Map()
        },
      },
    }
  }

  /** 一轮读取 = 5 个运维接口 + 1 次账号分组归属（桩的并发数据没有账号，不读账号性能） */
  const ROUND = 6

  it('不同平台分别缓存', async () => {
    const f = fakeClient()
    const svc = new OpsBoardService(f.client, () => NOW, 5000)
    await svc.get('1h', '')
    await svc.get('1h', 'openai')
    expect(f.calls).toHaveLength(ROUND * 2)
    expect(f.calls).toContain('dashboard/snapshot-v2?time_range=1h&platform=openai')
  })

  it('缓存时间内重复读取只请求一轮；过期后重新请求', async () => {
    let now = NOW
    const f = fakeClient()
    const svc = new OpsBoardService(f.client, () => now, 5000)
    await svc.get('1h')
    await svc.get('1h')
    expect(f.calls).toHaveLength(ROUND)
    now += 5001
    await svc.get('1h')
    expect(f.calls).toHaveLength(ROUND * 2)
  })

  it('同时到达的读取共用一个在途请求', async () => {
    const f = fakeClient()
    f.hold()
    const svc = new OpsBoardService(f.client, () => NOW, 0)
    const both = Promise.all([svc.get('5m'), svc.get('5m')])
    f.release()
    const [a, b] = await both
    expect(a).toBe(b)
    expect(f.calls).toHaveLength(ROUND)
  })
})

const baseConfig = (url: string): AppConfig => ({
  sub2apiUrl: url, sub2apiAdminKey: 'KEY', toolSecret: Buffer.alloc(32, 5), toolToken: null,
  host: '127.0.0.1', port: 0, authSiteUrl: 'unused', sessionSiteUrl: 'unused', batchSize: 10, batchTimeoutMs: 5000,
  headless: true, dbPath: ':memory:', publicDir: '/nonexistent',
})

describe('GET /api/board', () => {
  let fake: FakeSub2api
  let built: BuiltApp
  beforeEach(async () => {
    fake = await startFakeSub2api('KEY')
    fake.ops = {
      'dashboard/snapshot-v2?time_range=30m': snapshot,
      concurrency,
      'user-concurrency': users,
      'account-availability': availability,
      'settings/metric-thresholds': thresholds,
    }
    // 桩里账号 ID 从 1 开始，与 concurrency 样例的账号 ID 对应；第 3 个账号同时属于两个分组
    for (const [i, groupIds] of [[2], [2], [2, 9], [4]].entries()) fake.seed(`u${i + 1}@example.com`, { groupIds })
    built = await buildApp({ config: baseConfig(fake.url), authSite: stubAuthSite(), sub2api: new Sub2apiClient(fake.url, 'KEY', { retries: 0 }) })
  })
  afterEach(async () => {
    await built.app.close()
    await fake.close()
  })

  it('按时间范围读取 sub2api 并返回整理后的看板', async () => {
    const res = await built.app.inject({ method: 'GET', url: '/api/board?range=30m' })
    expect(res.statusCode).toBe(200)
    const data = res.json().data
    expect(data.range).toBe('30m')
    expect(data.errors).toEqual({})
    // 可用性样例里账号 1 可用、2 暂停、3 错误、4 限流，所以可用并发只有账号 1 的 10
    expect(data.concurrency.total).toMatchObject({ inUse: 50, capacity: 125, availableCapacity: 10, waiting: 3 })
    const groups = Object.fromEntries(data.concurrency.groups.map((x: { name: string }) => [x.name, x]))
    expect(groups.g2).toMatchObject({ capacity: 25, availableCapacity: 10 })
    expect(groups.g9).toMatchObject({ capacity: 5, availableCapacity: 0, waiting: 3 })
    expect(data.availability.total).toMatchObject({ total: 7, available: 1 })
    expect(fake.opsCalls).toContain('dashboard/snapshot-v2?time_range=30m')
  })

  it('某个接口失败时，只有对应部分为空，原因写在 errors', async () => {
    delete fake.ops['account-availability']
    const data = (await built.app.inject({ method: 'GET', url: '/api/board?range=30m' })).json().data
    expect(data.availability).toBeNull()
    expect(data.errors.availability).toMatch(/HTTP 404/)
    expect(data.concurrency.total).toMatchObject({ waiting: 3, availableCapacity: null })
  })

  it('按平台读取：概览请求带 platform；账号性能只读该平台的账号', async () => {
    fake.ops['dashboard/snapshot-v2?time_range=30m&platform=openai'] = snapshot
    fake.performance[3] = { avg_ttft_ms: 12190, ttft_samples: 265, avg_tps: 14.6, tps_samples: 343, upstream_error: { failures: 133, total: 1177, percent: 11.3, rate_limited: 131 } }
    const data = (await built.app.inject({ method: 'GET', url: '/api/board?range=30m&platform=openai' })).json().data
    expect(data.errors).toEqual({})
    expect(data.platform).toBe('openai')
    expect(data.platforms).toEqual(['anthropic', 'openai'])
    expect(data.performance.rows.map((r: { id: string }) => r.id)).toEqual(['3', '1', '2'])
    expect(data.performance.rows[0]).toMatchObject({ upstreamFailures: 133, ttftMs: 12190, tps: 14.6 })
  })

  it('非法平台名返回 400', async () => {
    const res = await built.app.inject({ method: 'GET', url: '/api/board?range=1h&platform=OpenAI%20X' })
    expect(res.statusCode).toBe(400)
  })

  it('非法时间范围返回 400', async () => {
    const res = await built.app.inject({ method: 'GET', url: '/api/board?range=7d' })
    expect(res.statusCode).toBe(400)
  })
})
