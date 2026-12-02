<script setup lang="ts">
import { computed } from 'vue'
import { api, type Account, type AccountStatus } from '../api/client'

const props = defineProps<{
  items: Account[]
  counts: Record<string, number>
  filter: string
  search: string
  page: number
  pageSize: number
  total: number
  locked: boolean
}>()
const emit = defineEmits<{
  'update:filter': [v: string]
  'update:search': [v: string]
  'update:page': [v: number]
  changed: []
}>()

const LABEL: Record<AccountStatus, string> = {
  pending: '待授权', authorizing: '授权中', authorized: '已授权', importing: '导入中', imported: '已导入',
  auth_failed: '授权失败', import_failed: '导入失败', import_unknown: '导入结果未知',
}
const statuses = Object.keys(LABEL) as AccountStatus[]
const all = computed(() => Object.values(props.counts).reduce((a, b) => a + b, 0))
const pages = computed(() => Math.max(1, Math.ceil(props.total / props.pageSize)))

async function remove(a: Account) {
  if (!confirm(`删除账号 ${a.email}？`)) return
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
      <h2 style="margin: 0">本地账号（共 {{ all }}）</h2>
      <select :value="filter" @change="emit('update:filter', ($event.target as HTMLSelectElement).value)">
        <option value="">全部状态</option>
        <option v-for="s in statuses" :key="s" :value="s">{{ LABEL[s] }}（{{ counts[s] ?? 0 }}）</option>
      </select>
      <input
        :value="search" placeholder="搜索邮箱"
        @input="emit('update:search', ($event.target as HTMLInputElement).value)"
      />
    </div>
    <table>
      <thead><tr><th>邮箱</th><th>状态</th><th>次数</th><th>最近错误</th><th>操作</th></tr></thead>
      <tbody>
        <tr v-for="a in items" :key="a.id">
          <td>{{ a.email }}</td>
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
    <div class="row" style="margin-top: 8px">
      <button :disabled="page <= 1" @click="emit('update:page', page - 1)">上一页</button>
      <span class="muted">第 {{ page }} / {{ pages }} 页，当前条件共 {{ total }} 条</span>
      <button :disabled="page >= pages" @click="emit('update:page', page + 1)">下一页</button>
    </div>
  </section>
</template>
