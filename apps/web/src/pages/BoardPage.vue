<script setup lang="ts">
import { computed, h, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  NAlert, NButton, NCard, NDataTable, NRadioButton, NRadioGroup, NSpace, NSwitch, NTag, type DataTableColumns,
} from 'naive-ui'
import { ApiError, api, type BoardJob, type BoardRange, type OpsBoard } from '../api/client'
import AvailabilityPanel from '../components/board/AvailabilityPanel.vue'
import ConcurrencyPanel from '../components/board/ConcurrencyPanel.vue'
import PerformancePanel from '../components/board/PerformancePanel.vue'
import StatTile from '../components/board/StatTile.vue'
import TrendChart from '../components/board/TrendChart.vue'
import {
  type Level, fmtBucket, fmtCompact, fmtInt, fmtMs, fmtPct, fmtRatio, healthLevel, loadLevel, maxLevel, minLevel, queueLevel,
} from '../lib/board-format'
import { formatCst } from '../lib-time'

/**
 * 运维看板：sub2api 的服务健康、延迟、流量、并发与排队、账号性能、上游账号池。
 * 可以按平台查看。每 10 秒刷新；页面不可见时暂停。数据只读，来自 sub2api 的管理接口。
 * @author wangzhong
 */
const REFRESH_MS = 10_000
const RANGES: { value: BoardRange; label: string }[] = [
  { value: '5m', label: '5 分钟' }, { value: '30m', label: '30 分钟' }, { value: '1h', label: '1 小时' },
  { value: '6h', label: '6 小时' }, { value: '24h', label: '24 小时' },
]
const PART_NAME: Record<string, string> = {
  snapshot: '概览与趋势', concurrency: '并发', users: '用户并发', availability: '账号可用性', thresholds: '指标阈值',
  accountGroups: '账号分组归属', performance: '账号性能',
}

const range = ref<BoardRange>('1h')
/** 空字符串表示全部平台 */
const platform = ref('')
const auto = ref(true)
const board = ref<OpsBoard | null>(null)
const loading = ref(false)
const loadError = ref('')
let timer = 0
/** 只采用最后一次请求的结果：切换平台或时间范围时，较早发出的请求可能较晚返回。 */
let seq = 0

async function load(): Promise<void> {
  const mine = ++seq
  loading.value = true
  try {
    const next = await api.board(range.value, platform.value)
    if (mine !== seq) return
    board.value = next
    loadError.value = ''
  } catch (e) {
    if (mine !== seq) return
    // 404：前端页面已更新，但后端进程还是旧代码（没有 /api/board）
    loadError.value = e instanceof ApiError && e.status === 404
      ? '后端没有看板接口。cpr-tool 后端进程还是旧版本，重启后再刷新页面'
      : (e as Error).message
  } finally {
    if (mine === seq) loading.value = false
  }
}

function tickRefresh(): void {
  if (auto.value && !document.hidden && !loading.value) void load()
}

watch([range, platform], () => void load())
onMounted(() => { void load(); timer = window.setInterval(tickRefresh, REFRESH_MS) })
onBeforeUnmount(() => window.clearInterval(timer))

const partErrors = computed(() => Object.entries(board.value?.errors ?? {}).map(([k, v]) => `${PART_NAME[k] ?? k}：${v}`))
const monitoringOff = computed(() => board.value?.concurrency?.enabled === false || board.value?.availability?.enabled === false)
const rangeLabel = computed(() => RANGES.find((r) => r.value === range.value)?.label ?? range.value)

interface Tile { label: string; value: string; sub?: string; level?: Level }

/** 第一行：服务健康（所选时间范围内）。 */
const healthTiles = computed<Tile[]>(() => {
  const o = board.value?.overview
  const t = board.value?.thresholds
  if (!o) return []
  const has = o.requestTotal > 0
  const pctOf = (r: number | null) => (has && r !== null ? r * 100 : null)
  return [
    { label: '健康分', value: String(o.healthScore), sub: '满分 100', level: healthLevel(o.healthScore) },
    { label: 'SLA', value: has ? fmtRatio(o.sla) : '—', sub: t?.slaPercentMin != null ? `下限 ${t.slaPercentMin}%` : '', level: minLevel(pctOf(o.sla), t?.slaPercentMin) },
    { label: '请求错误率', value: has ? fmtRatio(o.errorRate) : '—', sub: `计入 SLA 的错误 ${fmtInt(o.errorCountSla)} 次`, level: maxLevel(pctOf(o.errorRate), t?.errorRatePercentMax) },
    { label: '上游错误率', value: has ? fmtRatio(o.upstreamErrorRate) : '—', sub: `429 ${fmtInt(o.upstream429)} 次 · 529 ${fmtInt(o.upstream529)} 次`, level: maxLevel(pctOf(o.upstreamErrorRate), t?.upstreamErrorRatePercentMax) },
    { label: '首 token P99', value: fmtMs(o.ttft.p99), sub: t?.ttftP99MsMax != null ? `上限 ${fmtMs(t.ttftP99MsMax)}` : '', level: maxLevel(o.ttft.p99, t?.ttftP99MsMax) },
    { label: '请求数', value: fmtCompact(o.requestTotal), sub: `成功 ${fmtCompact(o.successCount)} · 业务限流 ${fmtInt(o.businessLimited)}` },
  ]
})

/** 第二行：容量（实时）。 */
const capacityTiles = computed<Tile[]>(() => {
  const o = board.value?.overview
  const c = board.value?.concurrency
  const u = board.value?.users
  const a = board.value?.availability
  const tiles: Tile[] = []
  if (c) {
    const t = c.total
    if (t.availableCapacity === null) {
      tiles.push({ label: '使用并发 / 配置并发', value: `${fmtInt(t.inUse)} / ${fmtInt(t.capacity)}`, sub: `负载 ${fmtPct(t.loadPct, 1)} · 账号可用性未知`, level: loadLevel(t.loadPct, t.capacity) })
    } else {
      tiles.push({
        label: '使用并发 / 可用并发', value: `${fmtInt(t.inUse)} / ${fmtInt(t.availableCapacity)}`,
        sub: `负载 ${fmtPct(t.loadPct, 1)} · 配置并发 ${fmtInt(t.capacity)}`, level: loadLevel(t.loadPct, Math.max(t.availableCapacity, 1)),
      })
    }
    const userWaiting = u?.total.waiting ?? 0
    const userLabel = platform.value ? '用户排队（不分平台）' : '用户排队'
    tiles.push({ label: '排队请求', value: fmtInt(c.total.waiting + userWaiting), sub: `账号排队 ${fmtInt(c.total.waiting)} · ${userLabel} ${u ? fmtInt(userWaiting) : '—'}`, level: queueLevel(c.total.waiting + userWaiting) })
  }
  if (a) {
    const t = a.total
    const level: Level = t.total > 0 && t.available === 0 ? 'critical' : t.error + t.rateLimited > 0 ? 'warning' : 'good'
    tiles.push({ label: '可用账号', value: `${fmtInt(t.available)} / ${fmtInt(t.total)}`, sub: `限流 ${t.rateLimited} · 错误 ${t.error} · 其他 ${t.other}`, level })
  }
  if (o) {
    tiles.push({ label: 'QPS（当前）', value: o.qps.current.toFixed(1), sub: `峰值 ${o.qps.peak.toFixed(1)} · 平均 ${o.qps.avg.toFixed(1)}` })
    tiles.push({ label: 'Token / 秒（当前）', value: fmtCompact(o.tps.current), sub: `${rangeLabel.value}内共 ${fmtCompact(o.tokenConsumed)}` })
  }
  return tiles
})

const trend = computed(() => board.value?.trend ?? [])
const times = computed(() => trend.value.map((p) => p.t))
const bucketText = computed(() => fmtBucket(board.value?.bucket || '1m'))

const latencyRows = computed(() => {
  const o = board.value?.overview
  if (!o) return []
  return [{ name: '总耗时', ...o.duration }, { name: '首 token', ...o.ttft }]
})
type LatencyRow = (typeof latencyRows.value)[number]
const latencyCols: DataTableColumns<LatencyRow> = [
  { title: '', key: 'name', width: 80 },
  ...(['p50', 'p90', 'p95', 'p99', 'avg', 'max'] as const).map((k) => ({
    title: k === 'avg' ? '平均' : k === 'max' ? '最大' : k.toUpperCase(), key: k,
    render: (r: LatencyRow) => fmtMs(r[k]),
  })),
]

const jobCols: DataTableColumns<BoardJob> = [
  { title: '后台任务', key: 'name', width: 215, ellipsis: { tooltip: true } },
  { title: '上次运行', key: 'lastRunAt', width: 170, render: (j) => h('span', { class: 'muted' }, formatCst(j.lastRunAt)) },
  {
    title: '状态', key: 'failing', width: 90,
    render: (j) => h(NTag, { type: j.failing ? 'error' : 'success', size: 'small', round: true, bordered: false }, { default: () => (j.failing ? '失败' : '正常') }),
  },
  { title: '说明', key: 'lastError', ellipsis: { tooltip: true }, render: (j) => h('span', { class: 'muted' }, (j.failing ? j.lastError : j.lastResult) ?? '—') },
]

const okTag = (ok: boolean | null | undefined) => (ok === null || ok === undefined ? '—' : ok ? '正常' : '异常')
</script>

<template>
  <n-card size="small">
    <n-space align="center" justify="space-between">
      <n-space align="center" :size="16">
        <n-radio-group v-model:value="platform" size="small">
          <n-radio-button value="">全部平台</n-radio-button>
          <n-radio-button v-for="p in board?.platforms ?? []" :key="p" :value="p">{{ p }}</n-radio-button>
        </n-radio-group>
        <n-radio-group v-model:value="range" size="small">
          <n-radio-button v-for="r in RANGES" :key="r.value" :value="r.value">{{ r.label }}</n-radio-button>
        </n-radio-group>
        <label class="muted"><n-switch v-model:value="auto" size="small" /> 每 10 秒自动刷新</label>
      </n-space>
      <n-space align="center" :size="12">
        <span class="muted">更新于 {{ board ? formatCst(board.generatedAt) : '—' }}（东八区）</span>
        <n-button size="small" :loading="loading" @click="load">立即刷新</n-button>
      </n-space>
    </n-space>
  </n-card>

  <n-alert v-if="loadError" type="error" :show-icon="false">
    读取看板失败：{{ loadError }}。{{ board ? `页面显示的是 ${formatCst(board.generatedAt)} 读取的数据。` : '' }}
  </n-alert>
  <n-alert v-if="partErrors.length" type="warning" :show-icon="false">
    以下部分读取失败，对应区域为空：<div v-for="e in partErrors" :key="e">{{ e }}</div>
  </n-alert>
  <n-alert v-if="monitoringOff" type="warning" :show-icon="false">sub2api 的实时监控已关闭，并发与账号可用性没有数据。在 sub2api 运维设置中开启后再查看。</n-alert>

  <div v-if="healthTiles.length" class="tiles">
    <stat-tile v-for="t in healthTiles" :key="t.label" v-bind="t" />
  </div>
  <div v-if="capacityTiles.length" class="tiles">
    <stat-tile v-for="t in capacityTiles" :key="t.label" v-bind="t" />
  </div>

  <concurrency-panel :concurrency="board?.concurrency ?? null" :users="board?.users ?? null" />

  <performance-panel
    :performance="board?.performance ?? null"
    :upstream-error-percent-max="board?.thresholds?.upstreamErrorRatePercentMax ?? null"
    :range-label="rangeLabel"
  />

  <n-card :title="`流量趋势（每 ${bucketText} 一个点，${rangeLabel}，不含未结束的时间段）`" size="small">
    <div class="charts">
      <div>
        <div class="chart-title">请求数</div>
        <trend-chart :times="times" :series="[{ name: '请求数', values: trend.map((p) => p.requests) }]" :format="fmtCompact" />
      </div>
      <div>
        <div class="chart-title">Token 数</div>
        <trend-chart :times="times" :series="[{ name: 'Token 数', values: trend.map((p) => p.tokens) }]" :format="fmtCompact" />
      </div>
      <div>
        <div class="chart-title">错误数</div>
        <trend-chart
          :times="times" :format="fmtCompact"
          :series="[
            { name: '计入 SLA 的错误', values: trend.map((p) => p.errorsSla) },
            { name: '上游 429', values: trend.map((p) => p.upstream429) },
            { name: '上游其他错误', values: trend.map((p) => p.upstreamOther) },
          ]"
        />
      </div>
    </div>
    <div v-if="!platform && board?.byPlatform.length" class="platform-traffic">
      <span class="muted">{{ rangeLabel }}内按平台：</span>
      <span v-for="p in board.byPlatform" :key="p.platform" class="muted">
        {{ p.platform }} 请求 {{ fmtCompact(p.requests) }} · Token {{ fmtCompact(p.tokens) }}
      </span>
    </div>
  </n-card>

  <div class="two-col">
    <n-card :title="`延迟（${rangeLabel}，只统计成功请求）`" size="small">
      <n-data-table :columns="latencyCols" :data="latencyRows" :row-key="(r: LatencyRow) => r.name" :bordered="false" size="small" />
    </n-card>
    <n-card :title="`系统（${board?.system ? formatCst(board.system.at) : '—'} 采样${platform ? '，全局，不分平台' : ''}）`" size="small">
      <div v-if="board?.system" class="sys">
        <span>CPU <b>{{ fmtPct(board.system.cpuPct, 1) }}</b></span>
        <span>内存 <b>{{ fmtPct(board.system.memPct, 1) }}</b></span>
        <span>数据库 <n-tag size="small" round :bordered="false" :type="board.system.dbOk === false ? 'error' : 'success'">{{ okTag(board.system.dbOk) }}</n-tag></span>
        <span>Redis <n-tag size="small" round :bordered="false" :type="board.system.redisOk === false ? 'error' : 'success'">{{ okTag(board.system.redisOk) }}</n-tag></span>
        <span>数据库连接 <b>{{ fmtInt(board.system.dbConnActive) }} / {{ fmtInt(board.system.dbMaxConns) }}</b></span>
        <span>goroutine <b>{{ fmtInt(board.system.goroutines) }}</b></span>
        <span>采样时排队 <b>{{ fmtInt(board.system.queueDepth) }}</b></span>
      </div>
      <n-data-table
        v-if="board?.jobs.length" :columns="jobCols" :data="board.jobs" :row-key="(j: BoardJob) => j.name"
        :bordered="false" size="small" style="margin-top: 10px"
      />
    </n-card>
  </div>

  <availability-panel :availability="board?.availability ?? null" />
</template>

<style scoped>
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
.charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; }
.chart-title { font-size: 13px; font-weight: 600; margin-bottom: 4px; }
.platform-traffic { display: flex; flex-wrap: wrap; gap: 16px; margin-top: 10px; }
.two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 16px; align-items: start; }
.sys { display: flex; flex-wrap: wrap; gap: 10px 20px; font-size: 13px; align-items: center; }
.sys b { font-variant-numeric: tabular-nums; }
</style>
