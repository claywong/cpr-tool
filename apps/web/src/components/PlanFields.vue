<script setup lang="ts">
import { NButton, NDatePicker, NFormItem, NInputNumber, NSelect, NSpace } from 'naive-ui'
import { addDays, atHour, EXPIRY_DAY_PRESETS, EXPIRY_HOUR_PRESETS, PLAN_OPTIONS } from '../lib/plans'

/** 套餐类型、单价、理论过期时间三项表单项，导入抽屉和编辑弹窗共用。三项都可以留空。 */
const planType = defineModel<string | null>('planType', { required: true })
const price = defineModel<number | null>('price', { required: true })
const expiresAt = defineModel<number | null>('expiresAt', { required: true })
</script>

<template>
  <n-form-item label="套餐类型">
    <n-select v-model:value="planType" :options="PLAN_OPTIONS" clearable placeholder="不填" />
  </n-form-item>
  <n-form-item label="单价（元/账号）">
    <n-input-number v-model:value="price" :min="0" :precision="2" :show-button="false" clearable placeholder="每个账号的价格，不填" style="width: 100%" />
  </n-form-item>
  <n-form-item label="理论过期时间">
    <n-space vertical style="width: 100%">
      <n-date-picker
        v-model:value="expiresAt" type="datetime" format="yyyy-MM-dd HH:00" :time-picker-props="{ format: 'HH' }"
        clearable style="width: 100%" placeholder="不填，精确到小时"
      />
      <n-space size="small">
        <n-button v-for="p in EXPIRY_HOUR_PRESETS" :key="p.label" size="tiny" @click="expiresAt = atHour(p.dayOffset, p.hour)">{{ p.label }}</n-button>
        <n-button v-for="p in EXPIRY_DAY_PRESETS" :key="p.days" size="tiny" @click="expiresAt = addDays(Date.now(), p.days)">{{ p.label }}</n-button>
      </n-space>
    </n-space>
  </n-form-item>
</template>
