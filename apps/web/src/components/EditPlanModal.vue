<script setup lang="ts">
import { ref, watch } from 'vue'
import { NButton, NForm, NModal, NSpace } from 'naive-ui'
import { api, type Account } from '../api/client'
import { notify } from '../lib/feedback'
import PlanFields from './PlanFields.vue'

/**
 * 修改本地账号的购买信息。
 * 单个账号：三项按表单整体保存，留空表示清空。
 * 多个账号：只修改填了的项，留空的项保持不变。
 */
const props = defineProps<{ accounts: Account[] | null }>()
const emit = defineEmits<{ close: []; done: [] }>()

const planType = ref<string | null>(null)
const price = ref<number | null>(null)
const expiresAt = ref<number | null>(null)
const saving = ref(false)

watch(() => props.accounts, (list) => {
  const only = list?.length === 1 ? list[0] : null
  planType.value = only?.planType ?? null
  price.value = only?.priceCents == null ? null : only.priceCents / 100
  expiresAt.value = only?.expiresAt ? new Date(only.expiresAt).getTime() : null
})

async function save() {
  if (!props.accounts) return
  const single = props.accounts.length === 1
  const plan: { planType?: string | null; price?: number | null; expiresAt?: string | null } = {}
  if (single || planType.value !== null) plan.planType = planType.value
  if (single || price.value !== null) plan.price = price.value
  if (single || expiresAt.value !== null) plan.expiresAt = expiresAt.value === null ? null : new Date(new Date(expiresAt.value).setMinutes(0, 0, 0)).toISOString()
  if (Object.keys(plan).length === 0) {
    notify.error('请至少填写一项')
    return
  }
  saving.value = true
  try {
    const r = await api.updatePlan(props.accounts.map((a) => a.id), plan)
    notify.success(`已更新 ${r.updated} 个账号`)
    emit('done')
  } catch (e) {
    notify.error((e as Error).message)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <n-modal
    :show="accounts !== null" preset="card" :title="accounts?.length === 1 ? `编辑套餐信息：${accounts[0].email}` : `设置套餐信息（${accounts?.length ?? 0} 个账号）`"
    style="width: min(520px, 92vw)" :mask-closable="!saving" :close-on-esc="!saving" @update:show="!$event && !saving && emit('close')"
  >
    <p v-if="accounts && accounts.length > 1" class="muted" style="margin-top: 0">只修改填写的项，留空的项保持不变。</p>
    <n-form label-placement="left" label-width="110">
      <plan-fields v-model:plan-type="planType" v-model:price="price" v-model:expires-at="expiresAt" />
    </n-form>
    <template #footer>
      <n-space justify="end">
        <n-button :disabled="saving" @click="emit('close')">取消</n-button>
        <n-button type="primary" :loading="saving" @click="save">保存</n-button>
      </n-space>
    </template>
  </n-modal>
</template>
