import type { FastifyInstance, FastifyReply } from 'fastify'
import type { Sub2apiClient } from '../clients/sub2api-client'
import { ACCOUNT_STATUSES, type AccountStatus, type Repository } from '../db/repository'
import { removeAccounts } from '../services/account-removal'
import { parseAccountLines } from '../lib/parse-accounts'
import { parsePlanMeta, parsePlanPatch } from '../lib/plan-meta'
import { SettingsError, type ImportSettingsService } from '../services/import-settings'
import { JobAlreadyRunningError, NothingToRunError, type JobEvent, type JobRunner } from '../services/job-runner'

/**
 * 工具自身的 HTTP 接口。响应沿用 cpr 的信封：{ code, message, data }。
 * @author wangzhong
 */
export interface ApiDeps {
  repo: Repository
  sub2api: Sub2apiClient
  runner: JobRunner
  importSettings: ImportSettingsService
}

const ok = (data: unknown) => ({ code: 200, message: 'OK', data })

function fail(reply: FastifyReply, status: number, message: string) {
  return reply.code(status).send({ code: status * 100 + 1, message, data: null })
}

const isStatus = (v: unknown): v is AccountStatus => ACCOUNT_STATUSES.includes(v as AccountStatus)

export function registerApi(app: FastifyInstance, { repo, sub2api, runner, importSettings }: ApiDeps): void {
  /** 返回 ids 中属于运行中任务的账号邮箱；没有运行中的任务时返回空数组。 */
  function busyEmails(ids: number[]): string[] {
    const jobId = runner.currentJobId()
    if (jobId === null) return []
    const inJob = new Set(repo.jobAccountIds(jobId))
    return ids.filter((id) => inJob.has(id)).map((id) => repo.getView(id)?.email ?? `#${id}`)
  }

  app.get('/api/health', async () => {
    const ping = await sub2api.ping()
    return ok({ version: '0.1.0', sub2api: ping, counts: repo.counts(), runningJobId: runner.currentJobId() })
  })

  app.get('/api/accounts', async (req, reply) => {
    const q = req.query as { status?: string; search?: string; page?: string; pageSize?: string }
    if (q.status && !isStatus(q.status)) return fail(reply, 400, 'status 取值不合法')
    const result = repo.list({
      status: q.status as AccountStatus | undefined,
      search: q.search,
      page: q.page ? Number(q.page) : undefined,
      pageSize: q.pageSize ? Number(q.pageSize) : undefined,
    })
    return ok({ ...result, counts: repo.counts() })
  })

  app.get('/api/sub2api/accounts', async (req, reply) => {
    const q = req.query as { search?: string; page?: string; pageSize?: string; sortBy?: string; sortOrder?: string }
    if (q.sortBy !== undefined && q.sortBy !== 'priority' && q.sortBy !== 'created_at') return fail(reply, 400, 'sortBy 只支持 priority、created_at')
    if (q.sortOrder !== undefined && q.sortOrder !== 'asc' && q.sortOrder !== 'desc') return fail(reply, 400, 'sortOrder 取值不合法')
    try {
      const page = await sub2api.listAccounts({
        search: q.search,
        // 缺省：优先级从小到大
        sortBy: q.sortBy ?? 'priority',
        sortOrder: q.sortOrder === 'desc' ? 'desc' : 'asc',
        page: q.page ? Number(q.page) : undefined,
        pageSize: q.pageSize ? Number(q.pageSize) : undefined,
      })
      // 邮箱能对上本地账号的，附上本地账号 ID 与状态，前端据此显示「重新导入」按钮
      const local = repo.findByEmails(page.items.flatMap((i) => (i.email ? [i.email] : [])))
      // 降智检测情况只是附加信息：查询失败时该列显示「—」，不影响账号列表
      const degradation = await sub2api.getDegradation(page.items.map((i) => i.id)).catch(() => null)
      const items = page.items.map((i) => {
        const hit = i.email ? local.get(i.email.toLowerCase()) : undefined
        return {
          ...i,
          degradation: degradation?.get(i.id) ?? null,
          localAccountId: hit?.id ?? null,
          localStatus: hit?.status ?? null,
        }
      })
      return ok({ ...page, items })
    } catch (e) {
      return fail(reply, 502, e instanceof Error ? e.message : '查询 sub2api 失败')
    }
  })

  app.get('/api/settings', async () => ok(importSettings.get()))

  app.put('/api/settings', async (req, reply) => {
    if (runner.currentJobId() !== null) return fail(reply, 409, '任务运行中，暂不能修改导入配置')
    try {
      return ok(await importSettings.save(req.body))
    } catch (e) {
      if (e instanceof SettingsError) return fail(reply, 400, e.message)
      return fail(reply, 502, e instanceof Error ? e.message : '保存失败')
    }
  })

  /** 可选的分组与代理（来自 sub2api，只读）。 */
  app.get('/api/sub2api/options', async (_req, reply) => {
    try {
      const [groups, proxies] = await Promise.all([sub2api.listGroups(), sub2api.listProxies()])
      return ok({ groups, proxies })
    } catch (e) {
      return fail(reply, 502, e instanceof Error ? e.message : '查询 sub2api 失败')
    }
  })

  app.post('/api/accounts/import-text', async (req, reply) => {
    const body = req.body as { text?: unknown; plan?: unknown } | null
    if (!body || typeof body.text !== 'string' || !body.text.trim()) return fail(reply, 400, 'text 不能为空')
    const meta = parsePlanMeta(body.plan)
    if (!meta.ok) return fail(reply, 400, meta.error)
    const parsed = parseAccountLines(body.text)
    const { added, addedIds, duplicates } = repo.addMany(parsed.accounts, meta.value)
    const skipped = [
      ...parsed.skipped,
      ...duplicates.map((email) => ({ line: 0, reason: `账号已存在：${email}` })),
    ]
    return ok({ added, addedIds, skipped })
  })

  /** 批量修改本地账号的购买信息。plan 里存在的键才修改，值为 null 表示清空。 */
  app.patch('/api/accounts/plan', async (req, reply) => {
    const body = (req.body ?? {}) as { ids?: unknown; plan?: unknown }
    const ids = body.ids
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500 || !ids.every(Number.isInteger)) {
      return fail(reply, 400, 'ids 必须是 1–500 个整数')
    }
    const patch = parsePlanPatch(body.plan)
    if (!patch.ok) return fail(reply, 400, patch.error)
    return ok({ updated: repo.updatePlan(ids as number[], patch.value) })
  })

  /**
   * 删除 sub2api 中的账号（单个或多个，不可恢复）。ids 是 sub2api 账号 ID。任务运行中不允许。
   * localIds 非空时，sub2api 删除成功后同步删除这些本地账号；sub2api 删除失败时本地保持原样。
   */
  app.post('/api/sub2api/accounts/delete', async (req, reply) => {
    const body = (req.body ?? {}) as { ids?: unknown; localIds?: unknown }
    const ids = body.ids
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500 || !ids.every((i) => typeof i === 'string' && /^\d+$/.test(i))) {
      return fail(reply, 400, 'ids 必须是 1–500 个 sub2api 账号 ID（数字字符串）')
    }
    const localIds = body.localIds ?? []
    if (!Array.isArray(localIds) || localIds.length > 500 || !localIds.every(Number.isInteger)) {
      return fail(reply, 400, 'localIds 必须是不超过 500 个整数')
    }
    if (runner.currentJobId() !== null) return fail(reply, 409, '任务运行中，暂不能删除 sub2api 账号')
    try {
      const unique = [...new Set(ids as string[])]
      await sub2api.deleteAccounts(unique)
      return ok({ deleted: unique.length, localRemoved: repo.deleteMany([...new Set(localIds as number[])]) })
    } catch (e) {
      return fail(reply, 502, e instanceof Error ? e.message : '删除 sub2api 账号失败')
    }
  })

  /** 批量删除本地账号；deleteRemote 为 true 时同步删除 sub2api 中同邮箱的账号。 */
  app.post('/api/accounts/delete', async (req, reply) => {
    const body = (req.body ?? {}) as { ids?: unknown; deleteRemote?: unknown }
    const ids = body.ids
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500 || !ids.every(Number.isInteger)) {
      return fail(reply, 400, 'ids 必须是 1–500 个整数')
    }
    if (body.deleteRemote !== undefined && typeof body.deleteRemote !== 'boolean') return fail(reply, 400, 'deleteRemote 必须是布尔值')
    const busy = busyEmails(ids as number[])
    if (busy.length > 0) return fail(reply, 409, `这些账号正在运行中的任务里，暂不能删除：${busy.join('、')}`)
    try {
      return ok(await removeAccounts(repo, sub2api, ids as number[], body.deleteRemote === true))
    } catch (e) {
      return fail(reply, 502, `同步删除 sub2api 账号失败，本地账号未删除：${e instanceof Error ? e.message : String(e)}`)
    }
  })

  app.delete('/api/accounts/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id)
    if (!Number.isInteger(id)) return fail(reply, 400, 'id 不合法')
    const busy = busyEmails([id])
    if (busy.length > 0) return fail(reply, 409, `该账号正在运行中的任务里，暂不能删除：${busy.join('、')}`)
    return repo.delete(id) ? ok(null) : fail(reply, 404, '账号不存在')
  })

  app.post('/api/jobs', async (req, reply) => {
    const body = (req.body ?? {}) as { accountIds?: unknown; statuses?: unknown }
    const ids = Array.isArray(body.accountIds) && body.accountIds.every(Number.isInteger) ? (body.accountIds as number[]) : undefined
    const statuses = Array.isArray(body.statuses) && body.statuses.every(isStatus) ? (body.statuses as AccountStatus[]) : undefined
    try {
      const jobId = runner.start({ ids, statuses })
      return ok({ jobId })
    } catch (e) {
      if (e instanceof JobAlreadyRunningError) return fail(reply, 409, e.message)
      if (e instanceof NothingToRunError) return fail(reply, 400, e.message)
      throw e
    }
  })

  app.get('/api/jobs/latest', async () => {
    const id = repo.latestJobId()
    return ok(id === null ? null : repo.getJob(id))
  })

  app.get('/api/jobs/:id', async (req, reply) => {
    const job = repo.getJob(Number((req.params as { id: string }).id))
    return job ? ok(job) : fail(reply, 404, '任务不存在')
  })

  app.post('/api/jobs/:id/stop', async (req, reply) => {
    const id = Number((req.params as { id: string }).id)
    return runner.stop(id) ? ok(null) : fail(reply, 409, '该任务不在运行中')
  })

  app.get('/api/jobs/:id/events', (req, reply) => {
    const id = Number((req.params as { id: string }).id)
    const job = repo.getJob(id)
    if (!job) return fail(reply, 404, '任务不存在')
    reply.hijack()
    const res = reply.raw
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    })
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    send('snapshot', job)
    if (job.status !== 'running') {
      res.end()
      return
    }
    const onEvent = (e: JobEvent) => {
      if (e.jobId !== id) return
      send(e.type, e)
      if (e.type === 'done') res.end()
    }
    runner.on('event', onEvent)
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000)
    res.on('close', () => {
      clearInterval(heartbeat)
      runner.off('event', onEvent)
    })
  })
}
