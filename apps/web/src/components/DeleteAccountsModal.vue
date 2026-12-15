<script setup lang="ts">
import { ref, watch } from 'vue'
import { NAlert, NButton, NCheckbox, NModal, NSpace } from 'naive-ui'
import { api, type Account } from '../api/client'
import { notify } from '../lib/feedback'

const props = defineProps<{ accounts: Account[] | null }>()
const emit = defineEmits<{ close: []; done: [] }>()

const alsoRemote = ref(false)
const deleting = ref(false)

watch(() => props.accounts, () => { alsoRemote.value = false })

async function confirm() {
  if (!props.accounts) return
  deleting.value = true
  try {
    const r = await api.removeMany(props.accounts.map((a) => a.id), alsoRemote.value)
    notify.success(`已删除本地账号 ${r.removed} 个${alsoRemote.value ? `，同步删除 sub2api 账号 ${r.sub2apiRemoved} 个` : ''}`)
    emit('done')
  } catch (e) {
    notify.error((e as Error).message)
  } finally {
    deleting.value = false
  }
}
</script>

<template>
  <n-modal
    :show="accounts !== null" preset="card" title="删除本地账号" style="width: min(480px, 92vw)"
    :mask-closable="!deleting" :close-on-esc="!deleting" @update:show="!$event && !deleting && emit('close')"
  >
    <template v-if="accounts">
      <p style="margin-top: 0">确认删除 {{ accounts.length }} 个本地账号？</p>
      <ul class="muted" style="max-height: 160px; overflow: auto; padding-left: 18px">
        <li v-for="a in accounts.slice(0, 8)" :key="a.id">{{ a.email }}</li>
        <li v-if="accounts.length > 8">… 另有 {{ accounts.length - 8 }} 个</li>
      </ul>
      <n-checkbox v-model:checked="alsoRemote">同步删除 sub2api 中这些邮箱的账号</n-checkbox>
      <n-alert v-if="alsoRemote" type="error" style="margin-top: 10px">
        将删除 sub2api 中这些邮箱的全部账号（含各个工作空间），不可恢复。
      </n-alert>
    </template>
    <template #footer>
      <n-space justify="end">
        <n-button :disabled="deleting" @click="emit('close')">取消</n-button>
        <n-button type="error" :loading="deleting" @click="confirm">{{ alsoRemote ? '删除本地并同步删除 sub2api' : '仅删除本地' }}</n-button>
      </n-space>
    </template>
  </n-modal>
</template>
