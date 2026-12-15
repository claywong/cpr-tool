<script setup lang="ts">
import { ref } from 'vue'
import { NAlert, NButton, NDrawer, NDrawerContent, NForm, NInput, NSpace } from 'naive-ui'
import { api } from '../api/client'
import { notify } from '../lib/feedback'
import PlanFields from './PlanFields.vue'
import { confirmRunSettings } from '../stores/importSettings'
import { bump, locked } from '../stores/appState'

const show = defineModel<boolean>('show', { required: true })
const text = ref('')
const busy = ref(false)
// 本批账号共用的购买信息；三项都可以留空
const planType = ref<string | null>(null)
const price = ref<number | null>(null)
const expiresAt = ref<number | null>(null)
const skipped = ref<{ line: number; reason: string }[]>([])

/** run=true：保存后立即只对本次新增的账号启动授权与导入。 */
async function submit(run: boolean) {
  if (run && !(await confirmRunSettings())) return
  busy.value = true
  try {
    const r = await api.importText(text.value, {
      planType: planType.value ?? undefined,
      price: price.value ?? undefined,
      expiresAt: expiresAt.value === null ? undefined : new Date(new Date(expiresAt.value).setMinutes(0, 0, 0)).toISOString(),
    })
    skipped.value = r.skipped
    if (r.added > 0) text.value = ''
    notify.success(`新增 ${r.added} 个，跳过 ${r.skipped.length} 行`)
    if (run && r.addedIds.length > 0) await api.startJob({ accountIds: r.addedIds })
    bump()
    if (!r.skipped.length) show.value = false
  } catch (e) {
    notify.error((e as Error).message)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <n-drawer v-model:show="show" :width="560">
    <n-drawer-content title="导入账号" closable>
      <n-input
        v-model:value="text" type="textarea" :rows="12" placeholder="邮箱----密码----MFA密钥（每行一条）"
        :input-props="{ spellcheck: false }" style="font-family: ui-monospace, monospace; font-size: 12px"
      />
      <n-form label-placement="left" label-width="110" style="margin-top: 16px">
        <plan-fields v-model:plan-type="planType" v-model:price="price" v-model:expires-at="expiresAt" />
      </n-form>
      <n-alert v-if="skipped.length" type="warning" title="以下行未导入" style="margin-top: 4px">
        <div v-for="(s, i) in skipped" :key="i" class="muted">{{ s.line ? `第 ${s.line} 行：` : '' }}{{ s.reason }}</div>
      </n-alert>
      <template #footer>
        <n-space>
          <n-button type="primary" :loading="busy" :disabled="locked || !text.trim()" @click="submit(true)">保存并运行</n-button>
          <n-button :disabled="busy || !text.trim()" @click="submit(false)">仅保存</n-button>
        </n-space>
      </template>
    </n-drawer-content>
  </n-drawer>
</template>
