<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { api, type Account, type AccountStatus } from '../api/client'
import { confirmRunSettings } from '../stores/importSettings'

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
  free_only: '仅 free，未导入',
}
const statuses = Object.keys(LABEL) as AccountStatus[]
const all = computed(() => Object.values(props.counts).reduce((a, b) => a + b, 0))
const pages = computed(() => Math.max(1, Math.ceil(props.total / props.pageSize)))

const selected = ref<Set<number>>(new Set())
const error = ref('')
const notice = ref('')
const allOnPage = computed(() => props.items.length > 0 && props.items.every((a) => selected.value.has(a.id)))

// 翻页、过滤后清掉已不在当前页的选中项，避免误操作看不见的账号
watch(() => props.items, (list) => {
  const ids = new Set(list.map((a) => a.id))
  selected.value = new Set([...selected.value].filter((id) => ids.has(id)))
})

function toggle(id: number) {
  const next = new Set(selected.value)
  if (!next.delete(id)) next.add(id)
  selected.value = next
}
function toggleAll() {
  selected.value = allOnPage.value ? new Set() : new Set(props.items.map((a) => a.id))
}

async function run(ids: number[], confirmText?: string) {
  if (confirmText && !confirm(confirmText)) return
  if (!confirmRunSettings()) return
  error.value = ''
  try {
    await api.startJob({ accountIds: ids })
    selected.value = new Set()
    emit('changed')
  } catch (e) {
    error.value = (e as Error).message
  }
}

const runSelected = () => {
  const chosen = props.items.filter((a) => selected.value.has(a.id))
  const done = chosen.filter((a) => a.status === 'imported').length
  const text = done
    ? `选中的 ${chosen.length} 个账号里有 ${done} 个已导入，会重新授权并更新 cpr。继续？`
    : undefined
  return run(chosen.map((a) => a.id), text)
}
const runOne = (a: Account) =>
  run([a.id], a.status === 'imported' ? `${a.email} 已导入过，将重新授权并更新 cpr。继续？` : undefined)

// 删除确认：行内「删除」与「删除选中」共用，确认条里可勾选是否同步删除 cpr 账号
const pendingDelete = ref<Account[] | null>(null)
const alsoCpr = ref(false)
const deleting = ref(false)

function askDelete(list: Account[]) {
  if (list.length === 0) return
  error.value = ''
  alsoCpr.value = false
  pendingDelete.value = list
}
const askDeleteSelected = () => askDelete(props.items.filter((a) => selected.value.has(a.id)))

async function confirmDelete() {
  const list = pendingDelete.value
  if (!list) return
  deleting.value = true
  error.value = ''
  try {
    const r = await api.removeMany(list.map((a) => a.id), alsoCpr.value)
    error.value = ''
    notice.value = `已删除本地账号 ${r.removed} 个${alsoCpr.value ? `，同步删除 cpr 账号 ${r.cprRemoved} 个` : ''}`
    pendingDelete.value = null
    selected.value = new Set()
    emit('changed')
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    deleting.value = false
  }
}

const label = (a: Account) => (a.status === 'pending' ? '运行' : a.status === 'imported' ? '重新导入' : '重试')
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
      <span class="grow" />
      <button class="primary" :disabled="locked || selected.size === 0" @click="runSelected">
        运行选中（{{ selected.size }}）
      </button>
      <button class="danger" :disabled="locked || selected.size === 0" @click="askDeleteSelected">
        删除选中（{{ selected.size }}）
      </button>
    </div>
    <div v-if="pendingDelete" class="modal-mask" @click.self="!deleting && (pendingDelete = null)">
      <div class="modal" role="dialog" aria-modal="true">
        <h2 style="margin: 0 0 8px">删除本地账号</h2>
        <p>确认删除 {{ pendingDelete.length }} 个本地账号？</p>
        <ul class="muted modal-list">
          <li v-for="a in pendingDelete.slice(0, 8)" :key="a.id">{{ a.email }}</li>
          <li v-if="pendingDelete.length > 8">… 另有 {{ pendingDelete.length - 8 }} 个</li>
        </ul>
        <label>
          <input v-model="alsoCpr" type="checkbox" />
          同步删除 cpr 中这些邮箱的账号
        </label>
        <p v-if="alsoCpr" class="err">将删除 cpr 中这些邮箱的全部账号（含各个工作空间），不可恢复。</p>
        <p v-if="error" class="err">{{ error }}</p>
        <div class="row" style="justify-content: flex-end; margin-top: 12px">
          <button :disabled="deleting" @click="pendingDelete = null">取消</button>
          <button class="danger" :disabled="deleting" @click="confirmDelete">
            {{ deleting ? '删除中…' : alsoCpr ? '删除本地并同步删除 cpr' : '仅删除本地' }}
          </button>
        </div>
      </div>
    </div>
    <p v-if="notice" class="muted">{{ notice }}</p>
    <p v-if="error" class="err">{{ error }}</p>
    <table>
      <thead>
        <tr>
          <th style="width: 28px"><input type="checkbox" :checked="allOnPage" :disabled="!items.length" @change="toggleAll" /></th>
          <th>邮箱</th><th>状态</th><th>次数</th><th>最近错误</th><th>操作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="a in items" :key="a.id">
          <td><input type="checkbox" :checked="selected.has(a.id)" @change="toggle(a.id)" /></td>
          <td>{{ a.email }}</td>
          <td><span class="badge" :class="a.status">{{ LABEL[a.status] }}</span></td>
          <td>{{ a.attempts }}</td>
          <td class="err">
            {{ a.error }}
            <div v-if="a.warning" class="warn">⚠ {{ a.warning }}</div>
          </td>
          <td class="row">
            <button :disabled="locked" @click="runOne(a)">{{ label(a) }}</button>
            <button class="danger" :disabled="locked" @click="askDelete([a])">删除</button>
          </td>
        </tr>
        <tr v-if="!items.length"><td colspan="6" class="muted">暂无账号</td></tr>
      </tbody>
    </table>
    <div class="row" style="margin-top: 8px">
      <button :disabled="page <= 1" @click="emit('update:page', page - 1)">上一页</button>
      <span class="muted">第 {{ page }} / {{ pages }} 页，当前条件共 {{ total }} 条</span>
      <button :disabled="page >= pages" @click="emit('update:page', page + 1)">下一页</button>
    </div>
  </section>
</template>
