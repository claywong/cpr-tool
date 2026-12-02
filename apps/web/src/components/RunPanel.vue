<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { api, type Job } from '../api/client'
import { confirmRunSettings } from '../stores/importSettings'

const props = defineProps<{ runningJobId: number | null }>()
const emit = defineEmits<{ changed: [] }>()

const retryCount = ref(0)
const workspaceId = ref('')
const error = ref('')
const jobId = ref<number | null>(null)
const job = ref<Job | null>(null)
const logs = ref<string[]>([])
let source: EventSource | null = null

const running = () => job.value?.status === 'running'

function close() {
  source?.close()
  source = null
}

function follow(id: number) {
  close()
  jobId.value = id
  logs.value = []
  source = new EventSource(api.eventsUrl(id))
  source.addEventListener('snapshot', (e) => {
    job.value = JSON.parse((e as MessageEvent).data)
    if (job.value?.status !== 'running') close()
  })
  source.addEventListener('item', (e) => {
    const d = JSON.parse((e as MessageEvent).data)
    const it = job.value?.items.find((i) => i.accountId === d.accountId)
    if (it) { it.status = d.status; it.message = d.message }
    logs.value.push(`${d.email} → ${d.status}${d.message ? `：${d.message}` : ''}`)
    emit('changed')
  })
  source.addEventListener('log', (e) => logs.value.push(JSON.parse((e as MessageEvent).data).message))
  source.addEventListener('done', (e) => {
    if (job.value) job.value.status = JSON.parse((e as MessageEvent).data).status
    close()
    emit('changed')
  })
}

async function start() {
  if (!confirmRunSettings()) return
  error.value = ''
  try {
    const { jobId: id } = await api.startJob({
      retryCount: retryCount.value,
      workspaceId: workspaceId.value || undefined,
    })
    follow(id)
    emit('changed')
  } catch (e) {
    error.value = (e as Error).message
  }
}

async function stop() {
  if (jobId.value) await api.stopJob(jobId.value).catch((e) => (error.value = (e as Error).message))
}

watch(() => props.runningJobId, (id) => { if (id && id !== jobId.value) follow(id) }, { immediate: true })
onBeforeUnmount(close)
defineExpose({ running })
</script>

<template>
  <section class="card">
    <h2>运行</h2>
    <div class="row">
      <label>授权失败自动重试 <input v-model.number="retryCount" type="number" min="0" max="3" style="width: 60px" /></label>
      <label>Team 空间 ID（可留空）<input v-model="workspaceId" /></label>
      <span class="grow" />
      <button class="primary" :disabled="running()" @click="start">开始运行</button>
      <button class="danger" :disabled="!running()" @click="stop">停止后续批次</button>
    </div>
    <p v-if="error" class="err">{{ error }}</p>
    <p v-if="job" class="muted">
      任务 #{{ job.id }}：{{ job.status === 'running' ? '运行中' : job.status === 'stopped' ? '已停止' : '已结束' }}，共 {{ job.total }} 个账号
    </p>
    <div class="log">{{ logs.join('\n') || '暂无日志' }}</div>
  </section>
</template>
