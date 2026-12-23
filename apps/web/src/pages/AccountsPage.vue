<script setup lang="ts">
import { computed, h, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { NButton, NCard, NDataTable, NInput, NSelect, NSpace, NTag, type DataTableColumns } from 'naive-ui'
import { api, type Account } from '../api/client'
import DeleteAccountsModal from '../components/DeleteAccountsModal.vue'
import EditPlanModal from '../components/EditPlanModal.vue'
import ImportDrawer from '../components/ImportDrawer.vue'
import { confirmDialog, notify } from '../lib/feedback'
import { formatCst } from '../lib-time'
import { formatDateTime, formatPrice, remainingText } from '../lib/plans'
import { ACCOUNT_STATUS_LABEL, ACCOUNT_STATUS_TAG } from '../lib/status'
import { appState, bump, locked } from '../stores/appState'
import { confirmRunSettings } from '../stores/importSettings'

const PAGE_SIZE = 50
const route = useRoute()
const router = useRouter()

const items = ref<Account[]>([])
const counts = ref<Record<string, number>>({})
const total = ref(0)
const loading = ref(false)
const checked = ref<number[]>([])
const showImport = ref(false)
const pendingDelete = ref<Account[] | null>(null)
const pendingPlan = ref<Account[] | null>(null)

// 筛选条件放在 URL 查询串里：刷新、前进后退都保持
const query = computed(() => ({
  status: (route.query.status as string) || '',
  q: (route.query.q as string) || '',
  page: Math.max(1, Number(route.query.page) || 1),
}))
function setQuery(patch: Record<string, string | number | undefined>) {
  const next: Record<string, string> = {}
  for (const [k, v] of Object.entries({ ...route.query, ...patch })) if (v !== undefined && v !== '' && v !== null) next[k] = String(v)
  void router.replace({ query: next })
}
const searchInput = ref(query.value.q)
let searchTimer = 0
watch(searchInput, (v) => {
  window.clearTimeout(searchTimer)
  searchTimer = window.setTimeout(() => setQuery({ q: v.trim(), page: undefined }), 300)
})

const statusOptions = computed(() => [
  { label: '全部状态', value: '' },
  ...Object.entries(ACCOUNT_STATUS_LABEL).map(([value, label]) => ({ label: `${label}（${counts.value[value] ?? 0}）`, value })),
])
const all = computed(() => Object.values(counts.value).reduce((a, b) => a + b, 0))

async function load(silent = false) {
  if (!silent) loading.value = true
  try {
    const r = await api.accounts({ status: query.value.status, search: query.value.q, page: query.value.page, pageSize: PAGE_SIZE })
    items.value = r.items
    counts.value = r.counts
    total.value = r.total
    // 翻页或过滤后，清掉已不在当前页的选中项，避免误操作看不见的账号
    const ids = new Set(r.items.map((a) => a.id))
    checked.value = checked.value.filter((id) => ids.has(id))
  } catch (e) {
    if (!silent) notify.error((e as Error).message)
  } finally {
    loading.value = false
  }
}

async function run(ids: number[], confirmText?: string) {
  if (confirmText && !(await confirmDialog({ content: confirmText }))) return
  if (!(await confirmRunSettings())) return
  try {
    await api.startJob({ accountIds: ids })
    checked.value = []
    notify.success(`已开始运行 ${ids.length} 个账号，进度见「运行任务」`)
    bump()
  } catch (e) {
    notify.error((e as Error).message)
  }
}
function runChecked() {
  const chosen = items.value.filter((a) => checked.value.includes(a.id))
  const done = chosen.filter((a) => a.status === 'imported').length
  void run(chosen.map((a) => a.id), done ? `选中的 ${chosen.length} 个账号里有 ${done} 个已导入，会重新授权并更新 sub2api。继续？` : undefined)
}
const runOne = (a: Account) =>
  run([a.id], a.status === 'imported' ? `${a.email} 已导入过，将重新授权并更新 sub2api。继续？` : undefined)
const runLabel = (a: Account) => (a.status === 'pending' ? '运行' : a.status === 'imported' ? '重新导入' : '重试')

function onPlanSaved() {
  pendingPlan.value = null
  bump()
}

function onDeleted() {
  pendingDelete.value = null
  checked.value = []
  bump()
}

const columns = computed<DataTableColumns<Account>>(() => [
  { type: 'selection' },
  { title: '邮箱', key: 'email', minWidth: 200 },
  {
    title: '状态', key: 'status', width: 120,
    render: (a) => h(NTag, { type: ACCOUNT_STATUS_TAG[a.status], size: 'small', round: true }, { default: () => ACCOUNT_STATUS_LABEL[a.status] }),
  },
  {
    title: '套餐 / 价格', key: 'planType', width: 110,
    render: (a) => {
      if (!a.planType && a.priceCents === null) return '—'
      return h('div', null, [
        a.planType ? h(NTag, { size: 'small', round: true }, { default: () => a.planType }) : null,
        a.priceCents === null ? null : h('div', { class: 'muted' }, formatPrice(a.priceCents)),
      ])
    },
  },
  {
    title: '理论过期', key: 'expiresAt', width: 150,
    render: (a) => {
      if (!a.expiresAt) return '—'
      const r = remainingText(a.expiresAt)
      return h('div', null, [
        h('div', null, formatDateTime(a.expiresAt)),
        h(NTag, { size: 'tiny', type: r.level === 'expired' ? 'error' : r.level === 'soon' ? 'warning' : 'default', bordered: false }, { default: () => r.text }),
      ])
    },
  },
  {
    title: '订单号', key: 'orderNo', width: 190,
    render: (a) => a.orderNo ?? '—',
  },
  { title: '次数', key: 'attempts', width: 60 },
  { title: '创建时间', key: 'createdAt', width: 170, render: (a) => h('span', { class: 'muted' }, formatCst(a.createdAt)) },
  {
    title: '最近错误', key: 'error', minWidth: 140,
    render: (a) => h('div', null, [
      a.error ? h('div', { class: 'err-text' }, a.error) : null,
    ]),
  },
  {
    title: '操作', key: 'actions', width: 200, fixed: 'right',
    render: (a) => h(NSpace, { size: 6, wrap: false }, {
      default: () => [
        h(NButton, { size: 'small', disabled: locked.value, onClick: () => runOne(a) }, { default: () => runLabel(a) }),
        h(NButton, { size: 'small', onClick: () => { pendingPlan.value = [a] } }, { default: () => '套餐' }),
        h(NButton, { size: 'small', type: 'error', secondary: true, onClick: () => { pendingDelete.value = [a] } }, { default: () => '删除' }),
      ],
    }),
  },
])

watch(query, () => void load(), { deep: true })
watch(() => appState.version, () => void load(true))
let poll = 0
onMounted(() => { void load(); poll = window.setInterval(() => void load(true), 5000) })
onBeforeUnmount(() => { window.clearInterval(poll); window.clearTimeout(searchTimer) })
</script>

<template>
  <n-card :title="`本地账号（共 ${all}）`">
    <template #header-extra>
      <n-button type="primary" @click="showImport = true">导入账号</n-button>
    </template>

    <n-space style="margin-bottom: 12px" align="center">
      <n-select :value="query.status" :options="statusOptions" style="width: 200px" @update:value="setQuery({ status: $event, page: undefined })" />
      <n-input v-model:value="searchInput" placeholder="搜索邮箱" clearable style="width: 240px" />
      <n-button type="primary" secondary :disabled="locked || !checked.length" @click="runChecked">运行选中（{{ checked.length }}）</n-button>
      <n-button secondary :disabled="!checked.length" @click="pendingPlan = items.filter((a) => checked.includes(a.id))">
        设置套餐信息（{{ checked.length }}）
      </n-button>
      <n-button type="error" secondary :disabled="!checked.length" @click="pendingDelete = items.filter((a) => checked.includes(a.id))">
        删除选中（{{ checked.length }}）
      </n-button>
    </n-space>

    <n-data-table
      remote :columns="columns" :data="items" :loading="loading" :row-key="(a: Account) => a.id" :scroll-x="1390"
      v-model:checked-row-keys="checked as never" :bordered="false"
      :pagination="{ page: query.page, pageSize: PAGE_SIZE, itemCount: total, showQuickJumper: true, prefix: ({ itemCount }) => `共 ${itemCount} 条` }"
      @update:page="setQuery({ page: $event })"
    />
  </n-card>

  <import-drawer v-model:show="showImport" />
  <edit-plan-modal :accounts="pendingPlan" @close="pendingPlan = null" @done="onPlanSaved" />
  <delete-accounts-modal :accounts="pendingDelete" @close="pendingDelete = null" @done="onDeleted" />
</template>
