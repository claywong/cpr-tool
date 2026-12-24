<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NButton, NCard, NInputNumber, NSpace, NSwitch } from 'naive-ui'
import { api, type GuardInfo, type SafetySettings } from '../api/client'
import { notify } from '../lib/feedback'
import { formatCst } from '../lib-time'

/**
 * 守护页的安全拦截监测配置。
 * @author wangzhong
 */
const props = defineProps<{ safety: GuardInfo['safety'] }>()
const emit = defineEmits<{ saved: [] }>()

const draft = ref<SafetySettings>({ ...props.safety.settings })
const busy = ref(false)
const dirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(props.safety.settings))

// 页面定时刷新：只有服务端配置变化时才覆盖正在编辑的内容
watch(() => JSON.stringify(props.safety.settings), (v) => { draft.value = JSON.parse(v) })

async function save() {
  busy.value = true
  try {
    await api.saveSafety(draft.value)
    notify.success('安全拦截监测配置已保存')
    emit('saved')
  } catch (e) {
    notify.error((e as Error).message)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <n-card title="安全拦截监测：账号集中报「Potentially unintended activity」时告警并暂停调度">
    <p class="muted" style="margin-top: 0">
      每分钟检查一次。分组里没有其他可调度账号时只告警。不自动恢复调度。
      {{ safety.notifyReady ? '' : '飞书未配置，只写守护日志。' }}
    </p>
    <n-space vertical :size="14">
      <n-space align="center" :size="20">
        <label><n-switch v-model:value="draft.enabled" /> 启用监测</label>
        <label><n-switch v-model:value="draft.autoPause" /> 自动暂停调度</label>
        <label>时间窗（分钟）<n-input-number v-model:value="draft.windowMinutes" :min="1" :max="60" style="width: 110px" /></label>
        <label>触发次数<n-input-number v-model:value="draft.threshold" :min="1" :max="1000" style="width: 120px" /></label>
      </n-space>
      <n-space align="center">
        <n-button type="primary" :loading="busy" :disabled="!dirty" @click="save">保存监测配置</n-button>
        <span v-if="safety.lastResult" class="muted">
          上次检查：{{ formatCst(safety.lastResult.at) }}（东八区）{{ safety.lastResult.error ?? '' }}
        </span>
      </n-space>
    </n-space>
  </n-card>
</template>
