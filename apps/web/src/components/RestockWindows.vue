<script setup lang="ts">
/** 自动补货的时间段设置。@author wangzhong */
import { NButton, NInput, NInputNumber, NSelect, NSpace } from 'naive-ui'

export interface TimeWindow {
  days: 'all' | 'workday' | 'holiday'
  start: string
  end: string
  target: number
}
const windows = defineModel<TimeWindow[]>()
defineProps<{ current?: string }>()
const days = [
  { label: '全部', value: 'all' },
  { label: '工作日', value: 'workday' },
  { label: '假日', value: 'holiday' },
]
function add() {
  windows.value = [...(windows.value ?? []), { days: 'all', start: '23:00', end: '08:00', target: 0 }]
}
function remove(i: number) {
  windows.value = windows.value!.filter((_, n) => n !== i)
}
</script>

<template>
  <n-space vertical :size="8">
    <n-space v-for="(w, i) in windows" :key="i" align="center">
      <n-select v-model:value="w.days" :options="days" style="width: 100px" />
      <n-input v-model:value="w.start" placeholder="HH:MM" style="width: 90px" />
      <span>至</span>
      <n-input v-model:value="w.end" placeholder="HH:MM" style="width: 90px" />
      <span>目标并发</span>
      <n-input-number
        :value="w.target"
        :min="0"
        :max="10000000"
        :precision="0"
        style="width: 130px"
        @update:value="w.target = $event ?? 0"
      />
      <n-button size="tiny" text type="error" @click="remove(i)">删除</n-button>
    </n-space>
    <n-space align="center">
      <n-button size="small" @click="add">添加时间段</n-button>
      <span class="muted">{{
        current
          ? '当前生效：' + current
          : '北京时间。重叠时取最小目标并发，0 表示不下单；结束早于开始表示跨零点。假日含周末和法定假日。'
      }}</span>
    </n-space>
  </n-space>
</template>
