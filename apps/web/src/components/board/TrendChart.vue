<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useThemeMode } from '../../lib/theme'
import { fmtClock, niceMax, seriesColor } from '../../lib/board-format'

/**
 * 折线趋势图（纯 SVG）：单一纵轴，2px 线，悬停显示十字线与各系列数值。
 * 两条及以上系列时显示图例，图例同时写出最新值，颜色不单独承载信息。
 * @author wangzhong
 */
export interface TrendSeries { name: string; values: number[] }

const props = withDefaults(
  defineProps<{ times: string[]; series: TrendSeries[]; format?: (n: number) => string; height?: number }>(),
  { format: (n: number) => String(n), height: 160 },
)

const PAD = { l: 58, r: 12, t: 10, b: 22 }
const { isDark } = useThemeMode()
const box = ref<HTMLDivElement | null>(null)
const width = ref(480)
const hover = ref<number | null>(null)
let observer: ResizeObserver | null = null

onMounted(() => {
  observer = new ResizeObserver(([entry]) => { width.value = Math.max(240, Math.floor(entry.contentRect.width)) })
  if (box.value) observer.observe(box.value)
})
onBeforeUnmount(() => observer?.disconnect())

const count = computed(() => props.times.length)
const plotW = computed(() => width.value - PAD.l - PAD.r)
const plotH = computed(() => props.height - PAD.t - PAD.b)
const top = computed(() => niceMax(Math.max(0, ...props.series.flatMap((s) => s.values))))
const x = (i: number): number => PAD.l + (count.value <= 1 ? plotW.value / 2 : (i / (count.value - 1)) * plotW.value)
const y = (v: number): number => PAD.t + (1 - v / top.value) * plotH.value

const lines = computed(() => props.series.map((s, i) => ({
  name: s.name,
  color: seriesColor(i, isDark.value),
  d: s.values.map((v, j) => `${j === 0 ? 'M' : 'L'}${x(j).toFixed(1)},${y(v).toFixed(1)}`).join(''),
  last: s.values[s.values.length - 1] ?? 0,
})))
const yTicks = computed(() => [0, 0.5, 1].map((f) => ({ y: y(top.value * f), text: props.format(top.value * f) })))
const xTicks = computed(() => {
  if (count.value === 0) return []
  const idx = [...new Set([0, Math.floor((count.value - 1) / 2), count.value - 1])]
  return idx.map((i) => ({
    x: x(i), text: fmtClock(props.times[i]),
    anchor: i === 0 ? 'start' : i === count.value - 1 ? 'end' : 'middle',
  }))
})
const surface = computed(() => (isDark.value ? '#18181c' : '#ffffff'))

function onMove(e: MouseEvent): void {
  if (count.value === 0) return
  const rect = (e.currentTarget as SVGRectElement).getBoundingClientRect()
  const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
  hover.value = Math.round(ratio * (count.value - 1))
}

const tip = computed(() => {
  const i = hover.value
  if (i === null || i >= count.value) return null
  const left = x(i) > width.value * 0.6 ? x(i) - 12 : x(i) + 12
  return {
    i, left, alignRight: x(i) > width.value * 0.6, time: fmtClock(props.times[i]),
    rows: lines.value.map((l, k) => ({ name: l.name, color: l.color, value: props.format(props.series[k].values[i] ?? 0), y: y(props.series[k].values[i] ?? 0) })),
  }
})
</script>

<template>
  <div ref="box" class="chart">
    <div v-if="series.length >= 2" class="legend">
      <span v-for="l in lines" :key="l.name" class="item">
        <i class="swatch" :style="{ background: l.color }" />{{ l.name }} <b>{{ format(l.last) }}</b>
      </span>
    </div>
    <div v-if="count === 0" class="empty" :style="{ height: `${height}px` }">暂无数据</div>
    <svg v-else :width="width" :height="height" role="img" :aria-label="series.map((s) => s.name).join('、') + ' 趋势'">
      <g class="grid">
        <line v-for="t in yTicks" :key="t.y" :x1="PAD.l" :x2="width - PAD.r" :y1="t.y" :y2="t.y" />
        <text v-for="t in yTicks" :key="`l${t.y}`" :x="PAD.l - 6" :y="t.y + 4" text-anchor="end">{{ t.text }}</text>
        <text v-for="t in xTicks" :key="`x${t.x}`" :x="t.x" :y="height - 6" :text-anchor="t.anchor">{{ t.text }}</text>
      </g>
      <path v-for="l in lines" :key="l.name" :d="l.d" :stroke="l.color" stroke-width="2" fill="none" stroke-linejoin="round" stroke-linecap="round" />
      <g v-if="tip">
        <line class="cross" :x1="x(tip.i)" :x2="x(tip.i)" :y1="PAD.t" :y2="height - PAD.b" />
        <circle v-for="r in tip.rows" :key="r.name" :cx="x(tip.i)" :cy="r.y" r="4" :fill="r.color" :stroke="surface" stroke-width="2" />
      </g>
      <rect :x="PAD.l" :y="0" :width="plotW" :height="height" fill="transparent" @mousemove="onMove" @mouseleave="hover = null" />
    </svg>
    <div v-if="tip" class="tip" :style="{ left: `${tip.left}px`, top: `${(series.length >= 2 ? 26 : 0) + 8}px`, transform: tip.alignRight ? 'translateX(-100%)' : 'none' }">
      <div class="tip-time">{{ tip.time }}</div>
      <div v-for="r in tip.rows" :key="r.name" class="tip-row">
        <i class="swatch" :style="{ background: r.color }" /><span>{{ r.name }}</span><b>{{ r.value }}</b>
      </div>
    </div>
  </div>
</template>

<style scoped>
.chart { position: relative; width: 100%; }
.legend { display: flex; flex-wrap: wrap; gap: 14px; font-size: 12px; margin-bottom: 6px; }
.legend .item { display: inline-flex; align-items: center; gap: 6px; opacity: .85; }
.legend b { font-weight: 600; font-variant-numeric: tabular-nums; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 2px; }
.grid line { stroke: currentColor; stroke-opacity: .12; }
.grid text { fill: currentColor; fill-opacity: .55; font-size: 11px; font-variant-numeric: tabular-nums; }
.cross { stroke: currentColor; stroke-opacity: .35; stroke-dasharray: 3 3; }
.empty { display: flex; align-items: center; justify-content: center; font-size: 12px; opacity: .55; }
.tip {
  position: absolute; pointer-events: none; padding: 8px 10px; border-radius: 6px; font-size: 12px; white-space: nowrap;
  background: rgba(20, 20, 24, .92); color: #efefef; box-shadow: 0 2px 8px rgba(0, 0, 0, .2); z-index: 2;
  border: 1px solid rgba(255, 255, 255, .14);
}
.tip-time { opacity: .7; margin-bottom: 4px; }
.tip-row { display: flex; align-items: center; gap: 6px; }
.tip-row b { margin-left: auto; padding-left: 12px; font-variant-numeric: tabular-nums; }
</style>
