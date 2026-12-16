<script setup lang="ts">
import { computed, h } from 'vue'
import { NCard, NDataTable, NProgress, NSpace, NTag, type DataTableColumns } from 'naive-ui'
import type { BoardAvailabilityRow, BoardUnavailable, BoardUnavailableReason, OpsBoard } from '../../api/client'
import { ACCOUNT_STATE as REASON, LEVEL_COLOR, fmtDuration, fmtInt, fmtPct } from '../../lib/board-format'
import { formatCst } from '../../lib-time'

/**
 * 上游账号池：各平台可用 / 限流 / 错误 / 其他不可用的账号数，以及每个不可用账号的原因与恢复时间。
 * @author wangzhong
 */
const props = defineProps<{ availability: OpsBoard['availability'] }>()

const rows = computed<BoardAvailabilityRow[]>(() => {
  const a = props.availability
  if (!a) return []
  return a.platforms.length > 1 ? [...a.platforms, a.total] : a.platforms
})

const reasonCounts = computed(() => {
  const counts = new Map<BoardUnavailableReason, number>()
  for (const u of props.availability?.unavailable ?? []) counts.set(u.reason, (counts.get(u.reason) ?? 0) + 1)
  return [...counts].map(([reason, n]) => ({ reason, n, ...REASON[reason] }))
})

function availableCell(r: BoardAvailabilityRow) {
  const pct = r.total > 0 ? (r.available / r.total) * 100 : 0
  const level = r.total > 0 && r.available === 0 ? 'critical' : 'good'
  return h('div', { style: 'display:flex;align-items:center;gap:8px' }, [
    h(NProgress, { type: 'line', percentage: pct, showIndicator: false, height: 6, color: LEVEL_COLOR[level], style: 'width: 96px' }),
    h('span', { style: 'font-variant-numeric: tabular-nums' }, `${fmtInt(r.available)}（${fmtPct(pct)}）`),
  ])
}

const countCell = (n: number, type: 'error' | 'warning' | 'default') =>
  n > 0 ? h(NTag, { type, size: 'small', round: true, bordered: false }, { default: () => fmtInt(n) }) : h('span', { class: 'muted' }, '0')

const platformCols: DataTableColumns<BoardAvailabilityRow> = [
  { title: '平台', key: 'platform', width: 120, render: (r) => (r.platform === '合计' ? h('b', null, '合计') : r.platform) },
  { title: '账号总数', key: 'total', width: 100, render: (r) => fmtInt(r.total) },
  { title: '可用', key: 'available', width: 200, render: availableCell },
  { title: '限流', key: 'rateLimited', width: 90, render: (r) => countCell(r.rateLimited, 'warning') },
  { title: '错误', key: 'error', width: 90, render: (r) => countCell(r.error, 'error') },
  { title: '其他不可用', key: 'other', width: 110, render: (r) => countCell(r.other, 'default') },
]

const unavailableCols: DataTableColumns<BoardUnavailable> = [
  { title: '账号', key: 'name', minWidth: 180, ellipsis: { tooltip: true } },
  { title: '平台', key: 'platform', width: 100 },
  { title: '分组', key: 'group', width: 140, ellipsis: { tooltip: true } },
  {
    title: '原因', key: 'reason', width: 130,
    render: (u) => h(NTag, { type: REASON[u.reason].type, size: 'small', round: true, bordered: false }, { default: () => REASON[u.reason].text }),
  },
  {
    title: '预计恢复', key: 'untilAt', width: 280,
    render: (u) => (u.untilAt
      ? h('span', { style: 'white-space: nowrap' }, [fmtDuration(u.remainingSec), h('span', { class: 'muted' }, `（${formatCst(u.untilAt)}）`)])
      : h('span', { class: 'muted' }, '—')),
  },
  { title: '说明', key: 'message', minWidth: 200, ellipsis: { tooltip: true }, render: (u) => h('span', { class: 'muted' }, u.message || '—') },
]
</script>

<template>
  <n-card title="上游账号池" size="small">
    <template #header-extra>
      <span class="muted">其他不可用 = 过载、临时不可调度、暂停调度、已停用</span>
    </template>
    <n-data-table :columns="platformCols" :data="rows" :row-key="(r: BoardAvailabilityRow) => r.platform" :bordered="false" size="small" />
    <n-space align="center" :size="8" style="margin: 14px 0 8px">
      <b style="font-size: 13px">不可用账号（{{ availability?.unavailable.length ?? 0 }}）</b>
      <n-tag v-for="c in reasonCounts" :key="c.reason" :type="c.type" size="small" round :bordered="false">{{ c.text }} {{ c.n }}</n-tag>
    </n-space>
    <n-data-table
      :columns="unavailableCols" :data="availability?.unavailable ?? []" :row-key="(u: BoardUnavailable) => u.id"
      :bordered="false" size="small" :max-height="360"
    />
  </n-card>
</template>
