<script setup lang="ts">
import { ref } from 'vue'
import { api } from '../api/client'
import { confirmRunSettings } from '../stores/importSettings'

const props = defineProps<{ locked: boolean }>()
const emit = defineEmits<{ imported: [] }>()
const text = ref('')
const busy = ref(false)
const result = ref<{ added: number; skipped: { line: number; reason: string }[] } | null>(null)
const error = ref('')

/** run=true：保存后立即只对本次新增的账号启动授权与导入。 */
async function submit(run: boolean) {
  if (run && !confirmRunSettings()) return
  busy.value = true
  error.value = ''
  try {
    const r = await api.importText(text.value)
    result.value = r
    if (r.added > 0) text.value = ''
    if (run && r.addedIds.length > 0) await api.startJob({ accountIds: r.addedIds })
    emit('imported')
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="card">
    <h2>导入账号</h2>
    <textarea v-model="text" rows="5" spellcheck="false" placeholder="邮箱----密码----MFA密钥（每行一条）" />
    <div class="row" style="margin-top: 8px">
      <button class="primary" :disabled="busy || props.locked || !text.trim()" title="保存账号并立即授权、导入 cpr（只处理本次新增的账号）" @click="submit(true)">保存并运行</button>
      <button :disabled="busy || !text.trim()" title="只保存到本地，稍后再点「开始运行」或逐个运行" @click="submit(false)">仅保存</button>
      <span v-if="result" class="muted">新增 {{ result.added }} 个，跳过 {{ result.skipped.length }} 行</span>
      <span v-if="error" class="err">{{ error }}</span>
    </div>
    <ul v-if="result?.skipped.length" class="muted">
      <li v-for="(s, i) in result.skipped" :key="i">{{ s.line ? `第 ${s.line} 行：` : '' }}{{ s.reason }}</li>
    </ul>
  </section>
</template>
