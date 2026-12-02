<script setup lang="ts">
import { ref } from 'vue'
import { api } from '../api/client'

const emit = defineEmits<{ imported: [] }>()
const text = ref('')
const busy = ref(false)
const result = ref<{ added: number; skipped: { line: number; reason: string }[] } | null>(null)
const error = ref('')

async function submit() {
  busy.value = true
  error.value = ''
  try {
    result.value = await api.importText(text.value)
    if (result.value.added > 0) text.value = ''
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
      <button class="primary" :disabled="busy || !text.trim()" @click="submit">导入</button>
      <span v-if="result" class="muted">新增 {{ result.added }} 个，跳过 {{ result.skipped.length }} 行</span>
      <span v-if="error" class="err">{{ error }}</span>
    </div>
    <ul v-if="result?.skipped.length" class="muted">
      <li v-for="(s, i) in result.skipped" :key="i">{{ s.line ? `第 ${s.line} 行：` : '' }}{{ s.reason }}</li>
    </ul>
  </section>
</template>
