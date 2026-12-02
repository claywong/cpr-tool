<script setup lang="ts">
import { computed, ref } from 'vue'
import { api, type Account, type AccountStatus } from '../api/client'

const props = defineProps<{ items: Account[]; counts: Record<string, number>; filter: string; locked: boolean }>()
const emit = defineEmits<{ 'update:filter': [v: string]; changed: [] }>()

const reveal = ref(false)
const LABEL: Record<AccountStatus, string> = {
  pending: '待授权', authorizing: '授权中', authorized: '已授权', importing: '导入中', imported: '已导入',
  auth_failed: '授权失败', import_failed: '导入失败', import_unknown: '导入结果未知',
}
const statuses = Object.keys(LABEL) as AccountStatus[]
const total = computed(() => Object.values(props.counts).reduce((a, b) => a + b, 0))

const show = (email: string) => (reveal.value ? email : `${email[0]}***${email.slice(email.indexOf('@'))}`)

async function remove(a: Account) {
  if (!confirm(`删除账号 ${show(a.email)}？`)) return
  await api.remove(a.id)
  emit('changed')
}
async function retry(a: Account) {
  await api.startJob({ accountIds: [a.id] })
  emit('changed')
}
</script>

<template>
  <section class="card">
    <div class="row" style="margin-bottom: 8px">
      <h2 style="margin: 0">账号（{{ total }}）</h2>
      <select :value="filter" @change="emit('update:filter', ($event.target as HTMLSelectElement).value)">
        <option value="">全部状态</option>
        <option v-for="s in statuses" :key="s" :value="s">{{ LABEL[s] }}（{{ counts[s] ?? 0 }}）</option>
      </select>
      <label class="muted"><input v-model="reveal" type="checkbox" /> 显示完整邮箱</label>
    </div>
    <table>
      <thead><tr><th>邮箱</th><th>状态</th><th>次数</th><th>最近错误</th><th>操作</th></tr></thead>
      <tbody>
        <tr v-for="a in items" :key="a.id">
          <td>{{ show(a.email) }}</td>
          <td><span class="badge" :class="a.status">{{ LABEL[a.status] }}</span></td>
          <td>{{ a.attempts }}</td>
          <td class="err">{{ a.error }}</td>
          <td class="row">
            <button :disabled="locked || a.status === 'imported'" @click="retry(a)">
              {{ a.status === 'pending' ? '运行' : '重试' }}
            </button>
            <button class="danger" :disabled="locked" @click="remove(a)">删除</button>
          </td>
        </tr>
        <tr v-if="!items.length"><td colspan="5" class="muted">暂无账号</td></tr>
      </tbody>
    </table>
  </section>
</template>
