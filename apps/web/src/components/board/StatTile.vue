<script setup lang="ts">
import { NIcon, NTag } from 'naive-ui'
import { AlertCircleOutline, CheckmarkCircleOutline, CloseCircleOutline } from '@vicons/ionicons5'
import { LEVEL_TAG, LEVEL_TEXT, type Level } from '../../lib/board-format'

/**
 * 看板指标卡：名称、数值、补充说明、状态标签（图标 + 文字，不只靠颜色）。
 * @author wangzhong
 */
withDefaults(defineProps<{ label: string; value: string; sub?: string; level?: Level }>(), { sub: '', level: 'none' })

const ICON = { good: CheckmarkCircleOutline, warning: AlertCircleOutline, critical: CloseCircleOutline, none: null }
</script>

<template>
  <div class="tile">
    <div class="head">
      <span class="label">{{ label }}</span>
      <n-tag v-if="level !== 'none'" :type="LEVEL_TAG[level]" size="small" round :bordered="false">
        <template v-if="ICON[level]" #icon><n-icon :component="ICON[level]!" /></template>
        {{ LEVEL_TEXT[level] }}
      </n-tag>
    </div>
    <div class="value">{{ value }}</div>
    <div v-if="sub" class="sub">{{ sub }}</div>
  </div>
</template>

<style scoped>
.tile { padding: 12px 14px; border: 1px solid var(--n-border-color, rgba(128, 128, 128, .2)); border-radius: 8px; min-height: 88px; }
.head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.label { font-size: 12px; opacity: .7; }
.value { font-size: 24px; font-weight: 600; margin-top: 6px; font-variant-numeric: tabular-nums; }
.sub { font-size: 12px; opacity: .6; margin-top: 2px; }
</style>
