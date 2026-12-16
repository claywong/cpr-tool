<script setup lang="ts">
import { computed, h, ref } from 'vue'
import { NCard, NDataTable, NProgress, NSwitch, NTabPane, NTabs, NTag, type DataTableColumns } from 'naive-ui'
import type { OpsBoard, BoardConcurrencyRow } from '../../api/client'
import {
  ACCOUNT_STATE, LEVEL_COLOR, LOAD_CRITICAL_PCT, LOAD_WARNING_PCT, fmtInt, fmtPct, loadLevel,
} from '../../lib/board-format'

/**
 * 并发与排队：按平台 / 分组 / 账号 / 用户查看使用并发、可用并发、配置并发、排队数。
 * - 可用并发：只计当前可用账号的并发上限。负载 = 使用 / 可用并发。
 * - 配置并发：账号并发上限之和，含暂停、限流、错误、停用的账号（sub2api 运维页的口径）。
 * 行已按「排队多 → 负载高」排序（后端排序）。
 * @author wangzhong
 */
const props = defineProps<{ concurrency: OpsBoard['concurrency']; users: OpsBoard['users'] }>()

const tab = ref<'platforms' | 'groups' | 'accounts' | 'users'>('platforms')
const busyOnly = ref(false)

const accounts = computed(() => {
  const rows = props.concurrency?.accounts ?? []
  return busyOnly.value ? rows.filter((r) => r.inUse > 0 || r.waiting > 0) : rows
})

/**
 * 负载单元格。分母：汇总行用可用并发（未知时用配置并发），账号行和用户行用自己的并发上限。
 * loadPct 已由后端按同样的口径算好，这里只决定没有分母时显示什么。
 */
const loadCell = (aggregate: boolean) => (r: BoardConcurrencyRow) => {
  const base = aggregate ? r.availableCapacity ?? r.capacity : r.capacity
  if (base <= 0 && r.inUse === 0) return h('span', { class: 'muted' }, aggregate && r.capacity > 0 ? '无可用账号' : '未设上限')
  const level = loadLevel(r.loadPct, Math.max(base, 1))
  return h('div', { style: 'display:flex;align-items:center;gap:8px' }, [
    h(NProgress, {
      type: 'line', percentage: Math.min(100, r.loadPct), showIndicator: false, height: 6,
      color: LEVEL_COLOR[level], style: 'width: 96px',
    }),
    h('span', { style: 'font-variant-numeric: tabular-nums' }, fmtPct(r.loadPct)),
  ])
}

function waitingCell(r: BoardConcurrencyRow) {
  if (r.waiting <= 0) return h('span', { class: 'muted' }, '0')
  return h(NTag, { type: 'warning', size: 'small', round: true, bordered: false }, { default: () => `排队 ${r.waiting}` })
}

function stateCell(r: BoardConcurrencyRow) {
  if (!r.state) return h('span', { class: 'muted' }, '—')
  const s = ACCOUNT_STATE[r.state]
  return h(NTag, { type: s.type, size: 'small', round: true, bordered: false }, { default: () => s.text })
}

function availableCell(r: BoardConcurrencyRow) {
  if (r.availableCapacity === null) return h('span', { class: 'muted' }, '—')
  return h('b', { style: 'font-variant-numeric: tabular-nums' }, fmtInt(r.availableCapacity))
}

/** 可用并发少于配置并发时，注明差额来自不可用账号。 */
function capacityCell(r: BoardConcurrencyRow) {
  const gap = r.availableCapacity === null ? 0 : r.capacity - r.availableCapacity
  return h('span', { class: 'muted', style: 'font-size: 13px' }, gap > 0 ? `${fmtInt(r.capacity)}（不可用 ${fmtInt(gap)}）` : fmtInt(r.capacity))
}

const num = (pick: (r: BoardConcurrencyRow) => number) => (a: BoardConcurrencyRow, b: BoardConcurrencyRow) => pick(a) - pick(b)

/** 平台、分组：汇总行。 */
function aggregateColumns(title: string, platform: boolean): DataTableColumns<BoardConcurrencyRow> {
  const cols: DataTableColumns<BoardConcurrencyRow> = [{ title, key: 'name', minWidth: 140, ellipsis: { tooltip: true } }]
  if (platform) cols.push({ title: '平台', key: 'platform', width: 100 })
  cols.push(
    { title: '使用并发', key: 'inUse', width: 96, sorter: num((r) => r.inUse), render: (r) => fmtInt(r.inUse) },
    { title: '可用并发', key: 'availableCapacity', width: 96, sorter: num((r) => r.availableCapacity ?? -1), render: availableCell },
    { title: '负载', key: 'loadPct', width: 160, sorter: num((r) => r.loadPct), render: loadCell(true) },
    { title: '排队', key: 'waiting', width: 96, sorter: num((r) => r.waiting), render: waitingCell },
    { title: '配置并发', key: 'capacity', width: 170, sorter: num((r) => r.capacity), render: capacityCell },
  )
  return cols
}

/** 账号、用户：单个对象，只有自己的并发上限。 */
function itemColumns(title: string, account: boolean): DataTableColumns<BoardConcurrencyRow> {
  const cols: DataTableColumns<BoardConcurrencyRow> = [{ title, key: 'name', minWidth: 180, ellipsis: { tooltip: true } }]
  if (account) {
    cols.push(
      { title: '状态', key: 'state', width: 120, render: stateCell },
      { title: '平台', key: 'platform', width: 100 },
      { title: '分组', key: 'group', width: 150, ellipsis: { tooltip: true } },
    )
  }
  cols.push(
    { title: '使用并发', key: 'inUse', width: 96, sorter: num((r) => r.inUse), render: (r) => fmtInt(r.inUse) },
    { title: '并发上限', key: 'capacity', width: 96, sorter: num((r) => r.capacity), render: (r) => fmtInt(r.capacity) },
    { title: '负载', key: 'loadPct', width: 160, sorter: num((r) => r.loadPct), render: loadCell(false) },
    { title: '排队', key: 'waiting', width: 96, sorter: num((r) => r.waiting), render: waitingCell },
  )
  return cols
}

const platformCols = aggregateColumns('平台', false)
const groupCols = aggregateColumns('分组', true)
const accountCols = itemColumns('账号', true)
const userCols = itemColumns('用户', false)
const rowKey = (r: BoardConcurrencyRow) => r.key
</script>

<template>
  <n-card title="并发与排队" size="small">
    <template #header-extra>
      <span class="muted">负载 = 使用 / 可用并发；≥ {{ LOAD_WARNING_PCT }}% 为注意，≥ {{ LOAD_CRITICAL_PCT }}% 为告警</span>
    </template>
    <p class="muted" style="margin: 0 0 8px">
      可用并发只计当前可用的账号。配置并发是全部账号的并发上限之和，含暂停调度、限流、错误、已停用的账号（sub2api 运维页显示的是配置并发）。
    </p>
    <n-tabs v-model:value="tab" type="line" size="small" animated>
      <n-tab-pane name="platforms" :tab="`按平台（${concurrency?.platforms.length ?? 0}）`">
        <n-data-table :columns="platformCols" :data="concurrency?.platforms ?? []" :row-key="rowKey" :bordered="false" size="small" />
      </n-tab-pane>
      <n-tab-pane name="groups" :tab="`按分组（${concurrency?.groups.length ?? 0}）`">
        <p class="muted" style="margin: 0 0 8px">一个账号可以属于多个分组，分组之间的数值不能相加。</p>
        <n-data-table :columns="groupCols" :data="concurrency?.groups ?? []" :row-key="rowKey" :bordered="false" size="small" :max-height="420" />
      </n-tab-pane>
      <n-tab-pane name="accounts" :tab="`按账号（${concurrency?.accounts.length ?? 0}）`">
        <label class="muted" style="display: inline-flex; gap: 8px; margin-bottom: 8px">
          <n-switch v-model:value="busyOnly" size="small" /> 只看有占用或排队的账号
        </label>
        <n-data-table :columns="accountCols" :data="accounts" :row-key="rowKey" :bordered="false" size="small" :max-height="420" />
      </n-tab-pane>
      <n-tab-pane name="users" :tab="`按用户（${users?.users.length ?? 0}）`">
        <p class="muted" style="margin: 0 0 8px">用户排队：用户自己的并发上限已满，请求在等待。只列出当前活跃的用户。</p>
        <n-data-table :columns="userCols" :data="users?.users ?? []" :row-key="rowKey" :bordered="false" size="small" :max-height="420" />
      </n-tab-pane>
    </n-tabs>
  </n-card>
</template>
