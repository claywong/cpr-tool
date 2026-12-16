<script setup lang="ts">
import { computed, h, ref, type VNode } from 'vue'
import { NAlert, NCard, NDataTable, NSpace, NSwitch, NTag, type DataTableColumns } from 'naive-ui'
import type { BoardAccountPerf, BoardPerformance } from '../../api/client'
import { ACCOUNT_STATE, fmtInt, fmtMs, fmtPct } from '../../lib/board-format'
import { formatCst } from '../../lib-time'

/**
 * 账号性能：每个账号最近一个窗口内的上游请求数、上游错误、平均 TTFT、token 速度。
 * 上游错误比例超过 sub2api 的上游错误率阈值时标红。
 * @author wangzhong
 */
const props = defineProps<{ performance: BoardPerformance | null; upstreamErrorPercentMax: number | null; rangeLabel: string }>()

const activeOnly = ref(true)

/** sub2api 账号性能规则暂停账号的原因。 */
const PERF_REASON: Record<string, string> = {
  tps: 'token 速度过低', ttft: 'TTFT 过高', upstream_error: '上游错误过多', degradation: '降智',
}

const hasTraffic = (r: BoardAccountPerf): boolean => r.upstreamTotal > 0 || r.tpsSamples > 0 || r.ttftSamples > 0
const rows = computed(() => (props.performance?.rows ?? []).filter((r) => !activeOnly.value || hasTraffic(r)))
const overLimit = (r: BoardAccountPerf): boolean =>
  props.upstreamErrorPercentMax !== null && r.upstreamPercent !== null && r.upstreamPercent > props.upstreamErrorPercentMax

const windowText = computed(() => {
  const p = props.performance
  if (!p?.windowStart || !p.windowEnd) return ''
  const minutes = Math.round((Date.parse(p.windowEnd) - Date.parse(p.windowStart)) / 60_000)
  return `sub2api 固定窗口，最近 ${minutes} 分钟：${formatCst(p.windowStart).slice(11, 16)} – ${formatCst(p.windowEnd).slice(11, 16)}`
})
const summary = computed(() => {
  const all = props.performance?.rows ?? []
  return { active: all.filter(hasTraffic).length, total: all.length, over: all.filter(overLimit).length }
})

const muted = (text: string) => h('span', { class: 'muted' }, text)
const nullLast = (pick: (r: BoardAccountPerf) => number | null) => (a: BoardAccountPerf, b: BoardAccountPerf) =>
  (pick(a) ?? -1) - (pick(b) ?? -1)

function stateCell(r: BoardAccountPerf) {
  const tags: VNode[] = []
  if (r.state) tags.push(h(NTag, { type: ACCOUNT_STATE[r.state].type, size: 'small', round: true, bordered: false }, { default: () => ACCOUNT_STATE[r.state!].text }))
  if (r.perfPaused) {
    const why = PERF_REASON[r.perfReason] ?? r.perfReason
    tags.push(h(NTag, { type: 'warning', size: 'small', round: true, bordered: false }, { default: () => `性能暂停${why ? `：${why}` : ''}` }))
  }
  return tags.length ? h(NSpace, { size: 4 }, { default: () => tags }) : muted('—')
}

function errorCell(r: BoardAccountPerf) {
  if (r.upstreamTotal === 0) return muted('—')
  const text = `${fmtInt(r.upstreamFailures)}（${fmtPct(r.upstreamPercent, 1)}）`
  if (overLimit(r)) return h(NTag, { type: 'error', size: 'small', round: true, bordered: false }, { default: () => text })
  return r.upstreamFailures > 0 ? h('span', null, text) : muted(text)
}

/**
 * TTFT、token 速度单元格。这两项来自 sub2api 后台计算的缓存：
 * 还没算出来时显示「统计中」（下一次刷新才有值），缓存过期时在数值后标「旧数据」。
 */
function statCell(r: BoardAccountPerf, value: number | null, format: (v: number) => string, samples: number) {
  if (value === null) {
    if (r.statisticsStatus === 'pending' || r.statisticsStatus === 'stale') return muted('统计中')
    if (r.statisticsStatus === 'unavailable') return muted('不可用')
    return muted('—')
  }
  const parts = [format(value), h('span', { class: 'muted' }, ` · ${fmtInt(samples)} 次`)]
  if (r.statisticsStatus === 'stale') parts.push(h('span', { class: 'muted' }, ' · 旧数据'))
  const title = r.statisticsAt ? `计算于 ${formatCst(r.statisticsAt)}` : undefined
  return h('span', { style: 'white-space: nowrap', title }, parts)
}

const columns: DataTableColumns<BoardAccountPerf> = [
  { title: '账号', key: 'name', minWidth: 200, ellipsis: { tooltip: true } },
  { title: '状态', key: 'state', width: 150, render: stateCell },
  { title: '平台', key: 'platform', width: 90 },
  {
    title: '并发（使用/总）', key: 'inUse', width: 130, sorter: nullLast((r) => r.inUse),
    render: (r) => {
      const total = r.capacity > 0 ? fmtInt(r.capacity) : '∞'
      const text = `${fmtInt(r.inUse)}/${total}`
      if (r.capacity > 0 && r.inUse >= r.capacity) return h(NTag, { type: 'warning', size: 'small', round: true, bordered: false }, { default: () => text })
      return r.inUse > 0 ? h('b', { style: 'font-variant-numeric: tabular-nums' }, text) : muted(text)
    },
  },
  { title: '上游请求', key: 'upstreamTotal', width: 100, sorter: nullLast((r) => r.upstreamTotal), render: (r) => fmtInt(r.upstreamTotal) },
  { title: '上游错误（比例）', key: 'upstreamPercent', width: 150, sorter: nullLast((r) => r.upstreamPercent), render: errorCell },
  {
    title: '其中限流', key: 'upstreamRateLimited', width: 96, sorter: nullLast((r) => r.upstreamRateLimited),
    render: (r) => (r.upstreamRateLimited > 0 ? fmtInt(r.upstreamRateLimited) : muted('0')),
  },
  {
    title: '平均 TTFT', key: 'ttftMs', width: 170, sorter: nullLast((r) => r.ttftMs),
    render: (r) => statCell(r, r.ttftMs, fmtMs, r.ttftSamples),
  },
  {
    title: 'Token 速度', key: 'tps', width: 190, sorter: nullLast((r) => r.tps),
    render: (r) => statCell(r, r.tps, (v) => `${v.toFixed(1)} 个/秒`, r.tpsSamples),
  },
]
</script>

<template>
  <n-card :title="`账号性能（${windowText || '最近窗口'}）`" size="small">
    <template #header-extra>
      <span class="muted">上游错误比例 &gt; {{ upstreamErrorPercentMax ?? '—' }}% 标红（sub2api 的上游错误率阈值）</span>
    </template>
    <p class="muted" style="margin: 0 0 8px">
      统计窗口由 sub2api 的设置 account-performance.window_minutes 决定，接口不接受时间参数，所以不随页面顶部的时间范围（{{ rangeLabel }}）变化。
      并发列显示「当前使用/总并发」，是实时值；占满时标橙，「∞」表示该账号没有设并发上限。
      平均 TTFT 只统计流式请求。Token 速度 = 每个请求的输出 token 数 ÷ 请求总耗时，再取平均。上游错误包含被上游限流的次数。
      TTFT 与 token 速度由 sub2api 在后台计算，显示「统计中」时，下一次刷新才有值。
    </p>
    <n-alert v-if="performance && !performance.upstreamWindowComplete" type="warning" :show-icon="false" style="margin-bottom: 8px">
      sub2api 进程启动不足一个窗口，上游请求与上游错误只统计了进程启动之后的部分。
    </n-alert>
    <n-space align="center" :size="16" style="margin-bottom: 8px">
      <label class="muted" style="display: inline-flex; gap: 8px"><n-switch v-model:value="activeOnly" size="small" /> 只看有请求的账号</label>
      <span class="muted">有请求的账号 {{ summary.active }} / {{ summary.total }}；上游错误比例超过阈值的 {{ summary.over }} 个</span>
    </n-space>
    <n-data-table :columns="columns" :data="rows" :row-key="(r: BoardAccountPerf) => r.id" :bordered="false" size="small" :max-height="460" />
  </n-card>
</template>
