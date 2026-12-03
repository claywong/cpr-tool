<script setup lang="ts">
import { computed, h, ref } from 'vue'
import { NAlert, NButton, NCard, NDataTable, NInputNumber, NInput, NLog, NSpace, NTag, type DataTableColumns } from 'naive-ui'
import type { JobItem } from '../api/client'
import { notify } from '../lib/feedback'
import { ACCOUNT_STATUS_LABEL, ACCOUNT_STATUS_TAG } from '../lib/status'
import { confirmRunSettings } from '../stores/importSettings'
import { follower, startJob, stopCurrentJob } from '../stores/jobFollower'

const retryCount = ref(0)
const workspaceId = ref('')

const job = computed(() => follower.job)
const running = computed(() => job.value?.status === 'running')
const jobText = computed(() => {
  const j = job.value
  if (!j) return ''
  const s = j.status === 'running' ? '运行中' : j.status === 'stopped' ? '已停止' : '已结束'
  return `任务 #${j.id}：${s}，共 ${j.total} 个账号`
})

async function start() {
  if (!(await confirmRunSettings())) return
  try {
    await startJob({ retryCount: retryCount.value, workspaceId: workspaceId.value || undefined })
  } catch (e) {
    notify.error((e as Error).message)
  }
}
async function stop() {
  try {
    await stopCurrentJob()
    notify.info('已请求停止，当前批次结束后不再继续')
  } catch (e) {
    notify.error((e as Error).message)
  }
}

const columns: DataTableColumns<JobItem> = [
  { title: '邮箱', key: 'email', minWidth: 220 },
  {
    title: '状态', key: 'status', width: 140,
    render: (i) => h(NTag, { size: 'small', round: true, type: ACCOUNT_STATUS_TAG[i.status] }, { default: () => ACCOUNT_STATUS_LABEL[i.status] }),
  },
  { title: '信息', key: 'message', render: (i) => h('span', { class: 'muted' }, i.message ?? '') },
]
</script>

<template>
  <n-card title="运行">
    <n-space align="center" :size="16">
      <label>授权失败自动重试 <n-input-number v-model:value="retryCount" :min="0" :max="3" style="width: 110px" /></label>
      <label>Team 空间 ID（可留空）<n-input v-model:value="workspaceId" style="width: 260px" /></label>
      <n-button type="primary" :disabled="running" @click="start">开始运行</n-button>
      <n-button type="error" secondary :disabled="!running" @click="stop">停止后续批次</n-button>
    </n-space>
    <div class="muted" style="margin-top: 8px">范围：待授权、授权失败、已授权、导入失败、导入结果未知的账号。</div>
    <n-alert v-if="job" :type="running ? 'info' : 'default'" :show-icon="false" style="margin-top: 12px">{{ jobText }}</n-alert>
  </n-card>

  <n-card v-if="job?.items.length" title="账号进度">
    <n-data-table :columns="columns" :data="job.items" :row-key="(i: JobItem) => i.accountId" :bordered="false" :max-height="320" size="small" />
  </n-card>

  <n-card title="日志">
    <n-log :log="follower.logs.join('\n') || '暂无日志'" :rows="16" />
  </n-card>
</template>
