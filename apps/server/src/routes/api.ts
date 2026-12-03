import type { FastifyInstance, FastifyReply } from 'fastify'
import type { CprClient } from '../clients/cpr-client'
import { ACCOUNT_STATUSES, type AccountStatus, type Repository } from '../db/repository'
import { removeAccounts } from '../services/account-removal'
import { parseAccountLines } from '../lib/parse-accounts'
import { SettingsError, type ImportSettingsService } from '../services/import-settings'
import { JobAlreadyRunningError, NothingToRunError, type JobEvent, type JobRunner } from '../services/job-runner'

/**
 * 工具自身的 HTTP 接口。响应沿用 cpr 的信封：{ code, message, data }。
 * @author wangzhong
 */
export interface ApiDeps {
  repo: Repository
  cpr: CprClient
  runner: JobRunner
  importSettings: ImportSettingsService
}

const ok = (data: unknown) => ({ code: 200, message: 'OK', data })

function fail(reply: FastifyReply, status: number, message: string) {
  return reply.code(status).send({ code: status * 100 + 1, message, data: null })
}

const isStatus = (v: unknown): v is AccountStatus => ACCOUNT_STATUSES.includes(v as AccountStatus)

export function registerApi(app: FastifyInstance, { repo, cpr, runner, importSettings }: ApiDeps): void {
  app.get('/api/health', async () => {
    const ping = await cpr.ping()
    return ok({ version: '0.1.0', cpr: ping, counts: repo.counts(), runningJobId: runner.currentJobId() })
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

  app.get('/api/cpr/accounts', async (req, reply) => {
    const q = req.query as { search?: string; page?: string; pageSize?: string }
    try {
      const page = await cpr.listAccounts({
        search: q.search,
        page: q.page ? Number(q.page) : undefined,
        pageSize: q.pageSize ? Number(q.pageSize) : undefined,
      })
      // 邮箱能对上本地账号的，附上本地账号 ID 与状态，前端据此显示「导入」按钮
      const local = repo.findByEmails(page.items.flatMap((i) => (i.email ? [i.email] : [])))
      const items = page.items.map((i) => {
        const hit = i.email ? local.get(i.email.toLowerCase()) : undefined
        return { ...i, localAccountId: hit?.id ?? null, localStatus: hit?.status ?? null }
      })
      return ok({ ...page, items })
    } catch (e) {
      return fail(reply, 502, e instanceof Error ? e.message : '查询 cpr 失败')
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

  /** 可选的分组与代理（来自 cpr，只读）。 */
  app.get('/api/cpr/options', async (_req, reply) => {
    try {
      const [groups, proxies] = await Promise.all([cpr.listGroups(), cpr.listProxies()])
      return ok({ groups, proxies })
    } catch (e) {
      return fail(reply, 502, e instanceof Error ? e.message : '查询 cpr 失败')
    }
  })

  app.post('/api/accounts/import-text', async (req, reply) => {
    const body = req.body as { text?: unknown } | null
    if (!body || typeof body.text !== 'string' || !body.text.trim()) return fail(reply, 400, 'text 不能为空')
    const parsed = parseAccountLines(body.text)
    const { added, addedIds, duplicates } = repo.addMany(parsed.accounts)
    const skipped = [
      ...parsed.skipped,
      ...duplicates.map((email) => ({ line: 0, reason: `账号已存在：${email}` })),
    ]
    return ok({ added, addedIds, skipped })
  })

  /** 批量删除本地账号；deleteCpr 为 true 时同步删除 cpr 中同邮箱的账号。 */
  app.post('/api/accounts/delete', async (req, reply) => {
    const body = (req.body ?? {}) as { ids?: unknown; deleteCpr?: unknown }
    const ids = body.ids
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500 || !ids.every(Number.isInteger)) {
      return fail(reply, 400, 'ids 必须是 1–500 个整数')
    }
    if (body.deleteCpr !== undefined && typeof body.deleteCpr !== 'boolean') return fail(reply, 400, 'deleteCpr 必须是布尔值')
    if (runner.currentJobId() !== null) return fail(reply, 409, '任务运行中，暂不能删除账号')
    try {
      return ok(await removeAccounts(repo, cpr, ids as number[], body.deleteCpr === true))
    } catch (e) {
      return fail(reply, 502, `同步删除 cpr 账号失败，本地账号未删除：${e instanceof Error ? e.message : String(e)}`)
    }
  })

  app.delete('/api/accounts/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id)
    if (!Number.isInteger(id)) return fail(reply, 400, 'id 不合法')
    if (runner.currentJobId() !== null) return fail(reply, 409, '任务运行中，暂不能删除账号')
    return repo.delete(id) ? ok(null) : fail(reply, 404, '账号不存在')
  })

  app.post('/api/jobs', async (req, reply) => {
    const body = (req.body ?? {}) as {
      accountIds?: unknown
      statuses?: unknown
      retryCount?: unknown
      workspaceId?: unknown
    }
    const ids = Array.isArray(body.accountIds) && body.accountIds.every(Number.isInteger) ? (body.accountIds as number[]) : undefined
    const statuses = Array.isArray(body.statuses) && body.statuses.every(isStatus) ? (body.statuses as AccountStatus[]) : undefined
    const retryCount = body.retryCount === undefined ? undefined : Number(body.retryCount)
    if (retryCount !== undefined && !(Number.isInteger(retryCount) && retryCount >= 0 && retryCount <= 3)) {
      return fail(reply, 400, 'retryCount 必须是 0–3 的整数')
    }
    const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId.trim() ? body.workspaceId.trim() : undefined
    try {
      const jobId = runner.start({ ids, statuses, retryCount, workspaceId })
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
