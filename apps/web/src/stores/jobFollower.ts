import { reactive, watch } from 'vue'
import { api, type Job } from '../api/client'
import { appState, bump } from './appState'

/**
 * 跟踪运行中的任务：通过 SSE 接收进度和日志。
 * 状态放在模块里，切换页面不会丢日志。
 *
 * @author wangzhong
 */
export const follower = reactive({
  jobId: null as number | null,
  job: null as Job | null,
  logs: [] as string[],
})

let source: EventSource | null = null

function close(): void {
  source?.close()
  source = null
}

export function follow(id: number): void {
  close()
  follower.jobId = id
  follower.logs = []
  source = new EventSource(api.eventsUrl(id))
  source.addEventListener('snapshot', (e) => {
    follower.job = JSON.parse((e as MessageEvent).data)
    if (follower.job?.status !== 'running') close()
  })
  source.addEventListener('item', (e) => {
    const d = JSON.parse((e as MessageEvent).data)
    const it = follower.job?.items.find((i) => i.accountId === d.accountId)
    if (it) { it.status = d.status; it.message = d.message }
    follower.logs.push(`${d.email} → ${d.status}${d.message ? `：${d.message}` : ''}`)
    bump()
  })
  source.addEventListener('log', (e) => follower.logs.push(JSON.parse((e as MessageEvent).data).message))
  source.addEventListener('done', (e) => {
    if (follower.job) follower.job.status = JSON.parse((e as MessageEvent).data).status
    close()
    bump()
  })
}

/** 服务端报告有任务在跑（含别处发起的），自动开始跟踪。 */
export function autoFollowRunningJob(): void {
  watch(
    () => appState.health?.runningJobId ?? null,
    (id) => { if (id && id !== follower.jobId) follow(id) },
    { immediate: true },
  )
}

export async function startJob(body: Parameters<typeof api.startJob>[0]): Promise<void> {
  const { jobId } = await api.startJob(body)
  follow(jobId)
  bump()
}

export async function stopCurrentJob(): Promise<void> {
  if (follower.jobId) await api.stopJob(follower.jobId)
}
