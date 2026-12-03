<script setup lang="ts">
import { computed, h, onMounted, ref, watch } from 'vue'
import { NButton, NCard, NDataTable, NInput, NSpace, NTag, type DataTableColumns } from 'naive-ui'
import { api, type CprAccount, type PageMeta } from '../api/client'
import { confirmDialog, notify } from '../lib/feedback'
import { formatCst } from '../lib-time'
import { appState, bump, locked } from '../stores/appState'
import { confirmRunSettings, reasonLabel } from '../stores/importSettings'

const items = ref<CprAccount[]>([])
const meta = ref<PageMeta>({ page: 1, pageSize: 50, total: 0, totalPages: 1 })
const page = ref(1)
const search = ref('')
const loading = ref(false)

async function load() {
  loading.value = true
  try {
    const r = await api.cprAccounts({ page: page.value, pageSize: 50, search: search.value })
    items.value = r.items
    meta.value = r.page
  } catch (e) {
    notify.error((e as Error).message)
  } finally {
    loading.value = false
  }
}

async function reimport(a: CprAccount) {
  if (a.localAccountId === null) return
  const ok = await confirmDialog({
    content: `将重新授权并导入 ${a.email}（会向授权站提交该账号，并更新 cpr 中的同一账号）。继续？`,
  })
  if (!ok || !(await confirmRunSettings())) return
  try {
    await api.startJob({ accountIds: [a.localAccountId] })
    notify.success(`已开始导入 ${a.email}，进度见「运行任务」`)
    bump()
  } catch (e) {
    notify.error((e as Error).message)
  }
}

const columns = computed<DataTableColumns<CprAccount>>(() => [
  { title: '邮箱', key: 'email', minWidth: 220, render: (a) => a.email ?? '—' },
  { title: '名称', key: 'name', minWidth: 230 },
  { title: '套餐', key: 'planType', width: 90 },
  {
    title: '状态', key: 'status', minWidth: 200,
    render: (a) => h('div', null, [
      h(NTag, { size: 'small', round: true, type: a.status === 'normal' ? 'success' : a.status === 'error' ? 'error' : 'default' }, { default: () => a.status }),
      a.errorReason ? h('div', { class: 'err-text', title: a.errorReason }, [h('strong', reasonLabel(a.errorReason))]) : null,
      a.errorMessage ? h('div', { class: 'err-text' }, a.errorMessage) : null,
    ]),
  },
  { title: '启用', key: 'enabled', width: 70, render: (a) => (a.enabled ? '是' : '否') },
  { title: 'RT', key: 'hasRefreshToken', width: 70, render: (a) => (a.hasRefreshToken ? '有' : '无') },
  { title: '添加时间', key: 'addedAt', width: 170, render: (a) => h('span', { class: 'muted' }, formatCst(a.addedAt)) },
  {
    title: '操作', key: 'actions', width: 90, fixed: 'right',
    render: (a) => a.localAccountId !== null
      ? h(NButton, { size: 'small', disabled: locked.value, title: locked.value ? '任务运行中' : `本地账号状态：${a.localStatus}`, onClick: () => reimport(a) }, { default: () => '导入' })
      : h('span', { class: 'muted' }, '—'),
  },
])

let timer = 0
watch(search, (v, _o, onCleanup) => {
  timer = window.setTimeout(() => { page.value = 1; void load() }, 300)
  onCleanup(() => window.clearTimeout(timer))
})
watch(page, load)
watch(() => appState.version, load)
onMounted(load)
</script>

<template>
  <n-card :title="`cpr 中的全部账号（共 ${meta.total}）`">
    <template #header-extra>
      <n-button :loading="loading" @click="load">刷新</n-button>
    </template>
    <n-space style="margin-bottom: 12px">
      <n-input v-model:value="search" placeholder="搜索邮箱或名称" clearable style="width: 260px" />
    </n-space>
    <n-data-table
      remote :columns="columns" :data="items" :loading="loading" :row-key="(a: CprAccount) => a.id" :scroll-x="1100" :bordered="false"
      :pagination="{ page, pageSize: meta.pageSize, itemCount: meta.total, prefix: ({ itemCount }) => `共 ${itemCount} 条` }"
      @update:page="page = $event"
    />
  </n-card>
</template>
