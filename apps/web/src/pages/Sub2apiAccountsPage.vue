<script setup lang="ts">
import { computed, h, onMounted, ref, watch } from 'vue'
import { NButton, NCard, NDataTable, NInput, NSpace, NTag, NTooltip, type DataTableColumns } from 'naive-ui'
import { api, type Sub2apiAccount, type Sub2apiProxy, type PageMeta } from '../api/client'
import { confirmDialog, notify } from '../lib/feedback'
import { formatCst } from '../lib-time'
import { appState, bump, locked } from '../stores/appState'
import { confirmRunSettings, reasonLabel } from '../stores/importSettings'

const items = ref<Sub2apiAccount[]>([])
const meta = ref<PageMeta>({ page: 1, pageSize: 50, total: 0, totalPages: 1 })
const page = ref(1)
const search = ref('')
const loading = ref(false)
type SortKey = 'priority' | 'created_at'
/** 排序字段与方向，默认优先级从小到大；取消排序时服务端仍按这个默认返回 */
const sort = ref<{ key: SortKey; order: 'asc' | 'desc' }>({ key: 'priority', order: 'asc' })
const sortOrderOf = (key: SortKey) => (sort.value.key === key ? (sort.value.order === 'asc' ? 'ascend' : 'descend') : false)
const checked = ref<string[]>([])
const deleting = ref(false)
/** 代理 ID → 代理，用于悬停时显示名称和 IP */
const proxies = ref(new Map<string, Sub2apiProxy>())

async function loadProxies() {
  try {
    proxies.value = new Map((await api.sub2apiOptions()).proxies.map((p) => [p.id, p]))
  } catch {
    // 代理信息只用于悬停提示，查询失败时只显示 ID
  }
}

/** 降智列：未建计划、有计划但无采样、有采样（0% 为正常，>0 为降智） */
function degradationCell(a: Sub2apiAccount) {
  const d = a.degradation
  if (!d) return h('span', { class: 'muted' }, '—')
  if (d.samples > 0 && d.percent !== null) {
    const percent = d.percent
    const bad = percent > 0
    return h(NTooltip, null, {
      trigger: () => h(NTag, { size: 'small', round: true, type: bad ? 'error' : 'success' }, { default: () => (bad ? `降智 ${percent.toFixed(0)}%` : '正常') }),
      default: () => `窗口内降智 ${percent.toFixed(1)}%，${d.samples} 轮探测${d.paused ? '；已被性能规则暂停' : ''}`,
    })
  }
  return h('span', { class: 'muted', title: d.planEnabled ? '已建检测计划，窗口内还没有可统计的探测结果' : '没有启用的质量检测计划' }, d.planEnabled ? '无数据' : '未检测')
}

function proxyCell(a: Sub2apiAccount) {
  const id = a.outboundProxyId
  if (id === null) return '—'
  const p = proxies.value.get(id)
  const tip = p ? `${p.name}  ${p.endpoint.replace(/^[a-z0-9+.-]+:\/\//i, '')}${p.enabled ? '' : '（已停用）'}` : '代理不存在或未加载'
  return h(NTooltip, null, { trigger: () => h('span', { style: 'cursor: default; border-bottom: 1px dotted' }, id), default: () => tip })
}

async function load() {
  loading.value = true
  try {
    const r = await api.sub2apiAccounts({ page: page.value, pageSize: 50, search: search.value, sortBy: sort.value.key, sortOrder: sort.value.order })
    items.value = r.items
    meta.value = r.page
    // 翻页或刷新后，只保留仍在当前页的勾选项
    const ids = new Set(r.items.map((i) => i.id))
    checked.value = checked.value.filter((id) => ids.has(id))
  } catch (e) {
    notify.error((e as Error).message)
  } finally {
    loading.value = false
  }
}

async function reimport(a: Sub2apiAccount) {
  if (a.localAccountId === null) return
  const ok = await confirmDialog({
    content: `将重新授权并导入 ${a.email}（会向转换站提交该账号，更新 sub2api 中同工作空间的账号，缺少的工作空间会新建）。继续？`,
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

/** 删除 sub2api 账号（单个或勾选的多个），不可恢复。 */
async function removeAccounts(list: Sub2apiAccount[]) {
  if (list.length === 0) return
  const names = list.slice(0, 5).map((a) => a.email ?? a.name).join('、')
  const ok = await confirmDialog({
    title: '删除 sub2api 账号',
    content: `将从 sub2api 删除 ${list.length} 个账号（${names}${list.length > 5 ? ` 等` : ''}），不可恢复。本地账号记录不会删除。继续？`,
    positiveText: '删除',
    danger: true,
  })
  if (!ok) return
  deleting.value = true
  try {
    const r = await api.deleteSub2apiAccounts(list.map((a) => a.id))
    notify.success(`已删除 sub2api 账号 ${r.deleted} 个`)
    checked.value = []
    await load()
  } catch (e) {
    notify.error((e as Error).message)
  } finally {
    deleting.value = false
  }
}

const columns = computed<DataTableColumns<Sub2apiAccount>>(() => [
  { type: 'selection' },
  { title: '邮箱', key: 'email', minWidth: 220, render: (a) => a.email ?? '—' },
  { title: '套餐', key: 'planType', width: 150 },
  { title: '代理 ID', key: 'outboundProxyId', width: 90, render: proxyCell },
  {
    title: '状态', key: 'status', minWidth: 200,
    render: (a) => h('div', null, [
      h(NTag, { size: 'small', round: true, type: a.status === 'active' ? 'success' : a.status === 'error' ? 'error' : 'default' }, { default: () => a.status }),
      // sub2api 的「暂停」是调度开关关闭，与 status 无关
      !a.schedulable ? h(NTag, { size: 'small', round: true, type: 'warning', style: 'margin-left: 6px', title: 'sub2api 中该账号的调度开关已关闭' }, { default: () => '已暂停' }) : null,
      a.errorReason ? h('div', { class: 'err-text', title: a.errorReason }, [h('strong', reasonLabel(a.errorReason))]) : null,
      a.errorMessage ? h('div', { class: 'err-text' }, a.errorMessage) : null,
    ]),
  },
  {
    title: '优先级', key: 'priority', width: 90,
    sorter: true, sortOrder: sortOrderOf('priority'),
    render: (a) => a.priority ?? '—' },
  { title: '降智', key: 'degradation', width: 100, render: degradationCell },
  {
    title: '并发', key: 'concurrency', width: 90,
    render: (a) => h('span', { title: '当前使用 / 并发上限' }, `${a.currentConcurrency ?? '—'} / ${a.concurrency ?? '—'}`),
  },
  { title: '可调度', key: 'enabled', width: 70, render: (a) => (a.enabled ? '是' : '否') },
  { title: '添加时间', key: 'addedAt', width: 170, sorter: true, sortOrder: sortOrderOf('created_at'), render: (a) => h('span', { class: 'muted' }, formatCst(a.addedAt)) },
  {
    title: '操作', key: 'actions', width: 170, fixed: 'right',
    render: (a) => h(NSpace, { size: 6, wrap: false }, () => [
      a.localAccountId !== null
        ? h(NButton, { size: 'small', disabled: locked.value, title: locked.value ? '任务运行中' : `本地账号状态：${a.localStatus}`, onClick: () => reimport(a) }, { default: () => '重新导入' })
        : null,
      h(NButton, { size: 'small', type: 'error', secondary: true, disabled: locked.value || deleting.value, title: locked.value ? '任务运行中' : '从 sub2api 删除', onClick: () => removeAccounts([a]) }, { default: () => '删除' }),
    ]),
  },
])

function onSorter(s: { columnKey: string | number; order: 'ascend' | 'descend' | false } | null) {
  // 列表头点第三次（取消排序）时回到默认：优先级从小到大
  const key: SortKey | null = s?.columnKey === 'priority' ? 'priority' : s?.columnKey === 'addedAt' ? 'created_at' : null
  sort.value = key && s && s.order ? { key, order: s.order === 'ascend' ? 'asc' : 'desc' } : { key: 'priority', order: 'asc' }
  // 页码变化会由 watch(page) 触发加载，避免重复请求
  if (page.value !== 1) page.value = 1
  else void load()
}

let timer = 0
watch(search, (v, _o, onCleanup) => {
  timer = window.setTimeout(() => { page.value = 1; void load() }, 300)
  onCleanup(() => window.clearTimeout(timer))
})
watch(page, load)
watch(() => appState.version, load)
onMounted(() => { void loadProxies(); void load() })
</script>

<template>
  <n-card :title="`sub2api 中的 openai 账号（共 ${meta.total}，同邮箱每个工作空间一条）`">
    <template #header-extra>
      <n-button :loading="loading" @click="load">刷新</n-button>
    </template>
    <n-space style="margin-bottom: 12px">
      <n-input v-model:value="search" placeholder="搜索邮箱或名称" clearable style="width: 260px" />
      <n-button type="error" secondary :disabled="locked || deleting || !checked.length" :loading="deleting" @click="removeAccounts(items.filter((a) => checked.includes(a.id)))">
        删除选中（{{ checked.length }}）
      </n-button>
    </n-space>
    <n-data-table
      remote :columns="columns" :data="items" :loading="loading" :row-key="(a: Sub2apiAccount) => a.id" :scroll-x="1400" :bordered="false"
      v-model:checked-row-keys="checked as never"
      :pagination="{ page, pageSize: meta.pageSize, itemCount: meta.total, prefix: ({ itemCount }) => `共 ${itemCount} 条` }"
      @update:page="page = $event"
      @update:sorter="onSorter"
    />
  </n-card>
</template>
