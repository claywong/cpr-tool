<script setup lang="ts">
import { computed, h, onMounted, ref, watch } from 'vue'
import { NAlert, NButton, NCard, NCheckbox, NDataTable, NInput, NModal, NSpace, NTag, NTooltip, type DataTableColumns } from 'naive-ui'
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

/** 使用率列：<70% 绿，70–90% 黄，≥90% 红；重置时间已过时快照已失效，显示「已重置」 */
function usageCell(a: Sub2apiAccount, which: 'fiveHour' | 'sevenDay') {
  const w = a.usage?.[which]
  if (!w) return h('span', { class: 'muted' }, '—')
  const percent = Math.round(w.percent)
  const detail = `${w.resetAt ? `重置时间 ${formatCst(w.resetAt)}` : '无重置时间'}；快照更新于 ${a.usage?.updatedAt ? formatCst(a.usage.updatedAt) : '未知'}`
  if (w.resetAt && new Date(w.resetAt).getTime() < Date.now()) {
    return h(NTooltip, null, {
      trigger: () => h(NTag, { size: 'small', round: true }, { default: () => '已重置' }),
      default: () => `快照里是 ${percent}%，但重置时间已过，当前用量未知。${detail}`,
    })
  }
  const type = percent >= 90 ? 'error' : percent >= 70 ? 'warning' : 'success'
  return h(NTooltip, null, {
    trigger: () => h(NTag, { size: 'small', round: true, type }, { default: () => `${percent}%` }),
    default: () => detail,
  })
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

/** 待确认删除的 sub2api 账号；null 表示弹窗关闭 */
const pendingDelete = ref<Sub2apiAccount[] | null>(null)
/** 是否同步删除本地账号，每次打开弹窗都默认选中 */
const alsoLocal = ref(true)
/** 待删账号对应的本地账号 ID（去重；没有本地账号的行不计） */
const pendingLocalIds = computed(() => [...new Set((pendingDelete.value ?? []).flatMap((a) => (a.localAccountId === null ? [] : [a.localAccountId])))])

function askRemove(list: Sub2apiAccount[]) {
  if (list.length === 0) return
  alsoLocal.value = true
  pendingDelete.value = list
}

/** 删除 sub2api 账号（单个或勾选的多个），不可恢复；可同步删除本地账号。 */
async function removeAccounts() {
  const list = pendingDelete.value
  if (!list || list.length === 0) return
  deleting.value = true
  try {
    const r = await api.deleteSub2apiAccounts(list.map((a) => a.id), alsoLocal.value ? pendingLocalIds.value : [])
    notify.success(`已删除 sub2api 账号 ${r.deleted} 个${alsoLocal.value ? `，同步删除本地账号 ${r.localRemoved} 个` : ''}`)
    pendingDelete.value = null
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
  { title: '邮箱', key: 'email', minWidth: 240, render: (a) => a.email ?? '—' },
  {
    title: '套餐', key: 'planType', width: 150,
    // 去掉固定前缀，避免换行；悬停看完整套餐名
    render: (a) => h('span', { title: a.planType }, a.planType.replace(/^self_serve_/, '')),
  },
  {
    title: '所在分组', key: 'groups', width: 150,
    render: (a) => a.groups.length
      ? h(NSpace, { size: 4 }, () => a.groups.map((g) => h(NTag, { key: g.id, size: 'small', round: true }, { default: () => g.name })))
      : h('span', { class: 'muted' }, '—'),
  },
  { title: '代理 ID', key: 'outboundProxyId', width: 80, render: proxyCell },
  {
    title: '状态', key: 'status', width: 130,
    render: (a) => h('div', null, [
      h(NTag, { size: 'small', round: true, type: a.status === 'active' ? 'success' : a.status === 'error' ? 'error' : 'default' }, { default: () => a.status }),
      // sub2api 的「暂停」是调度开关关闭，与 status 无关
      !a.schedulable ? h(NTag, { size: 'small', round: true, type: 'warning', style: 'margin-left: 6px', title: 'sub2api 中该账号的调度开关已关闭' }, { default: () => '已暂停' }) : null,
      a.errorReason ? h('div', { class: 'err-text', title: a.errorReason }, [h('strong', reasonLabel(a.errorReason))]) : null,
      a.errorMessage ? h('div', { class: 'err-text err-clamp', title: a.errorMessage }, a.errorMessage) : null,
    ]),
  },
  {
    title: '优先级', key: 'priority', width: 90,
    sorter: true, sortOrder: sortOrderOf('priority'),
    render: (a) => a.priority ?? '—' },
  { title: '降智', key: 'degradation', width: 100, render: degradationCell },
  {
    title: '并发', key: 'concurrency', width: 80,
    render: (a) => h('span', { title: '当前使用 / 并发上限' }, `${a.currentConcurrency ?? '—'} / ${a.concurrency ?? '—'}`),
  },
  { title: '5h', key: 'usage5h', width: 80, render: (a) => usageCell(a, 'fiveHour') },
  { title: '周限', key: 'usage7d', width: 80, render: (a) => usageCell(a, 'sevenDay') },
  { title: '可调度', key: 'enabled', width: 80, render: (a) => (a.enabled ? '是' : '否') },
  { title: '添加时间', key: 'addedAt', width: 170, sorter: true, sortOrder: sortOrderOf('created_at'), render: (a) => h('span', { class: 'muted' }, formatCst(a.addedAt)) },
  {
    title: '操作', key: 'actions', width: 160, fixed: 'right',
    render: (a) => h(NSpace, { size: 6, wrap: false }, () => [
      a.localAccountId !== null
        ? h(NButton, { size: 'small', disabled: locked.value, title: locked.value ? '任务运行中' : `本地账号状态：${a.localStatus}`, onClick: () => reimport(a) }, { default: () => '重新导入' })
        : null,
      h(NButton, { size: 'small', type: 'error', secondary: true, disabled: locked.value || deleting.value, title: locked.value ? '任务运行中' : '从 sub2api 删除', onClick: () => askRemove([a]) }, { default: () => '删除' }),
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
      <n-button type="error" secondary :disabled="locked || deleting || !checked.length" :loading="deleting" @click="askRemove(items.filter((a) => checked.includes(a.id)))">
        删除选中（{{ checked.length }}）
      </n-button>
    </n-space>
    <n-data-table
      remote :columns="columns" :data="items" :loading="loading" :row-key="(a: Sub2apiAccount) => a.id" :scroll-x="1630" :bordered="false"
      v-model:checked-row-keys="checked as never"
      :pagination="{ page, pageSize: meta.pageSize, itemCount: meta.total, prefix: ({ itemCount }) => `共 ${itemCount} 条` }"
      @update:page="page = $event"
      @update:sorter="onSorter"
    />

    <n-modal
      :show="pendingDelete !== null" preset="card" title="删除 sub2api 账号" style="width: min(480px, 92vw)"
      :mask-closable="!deleting" :close-on-esc="!deleting" @update:show="!$event && !deleting && (pendingDelete = null)"
    >
      <template v-if="pendingDelete">
        <p style="margin-top: 0">将从 sub2api 删除 {{ pendingDelete.length }} 个账号，不可恢复。</p>
        <ul class="muted" style="max-height: 160px; overflow: auto; padding-left: 18px">
          <li v-for="a in pendingDelete.slice(0, 8)" :key="a.id">{{ a.email ?? a.name }}</li>
          <li v-if="pendingDelete.length > 8">… 另有 {{ pendingDelete.length - 8 }} 个</li>
        </ul>
        <n-checkbox v-model:checked="alsoLocal" :disabled="deleting">
          同步删除本地账号（{{ pendingLocalIds.length }} 个）
        </n-checkbox>
        <n-alert v-if="alsoLocal && pendingLocalIds.length" type="warning" style="margin-top: 10px">
          本地账号含密码和 TOTP 密钥，删除后不能重新导入。
        </n-alert>
      </template>
      <template #footer>
        <n-space justify="end">
          <n-button :disabled="deleting" @click="pendingDelete = null">取消</n-button>
          <n-button type="error" :loading="deleting" @click="removeAccounts">{{ alsoLocal ? '删除 sub2api 并同步删除本地' : '仅删除 sub2api' }}</n-button>
        </n-space>
      </template>
    </n-modal>
  </n-card>
</template>
