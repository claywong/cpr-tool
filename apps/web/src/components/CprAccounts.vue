<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { api, type CprAccount, type PageMeta } from '../api/client'
import { formatCst } from '../lib-time'
import { confirmRunSettings, reasonLabel } from '../stores/importSettings'

const props = defineProps<{ refreshKey: number; locked: boolean }>()
const emit = defineEmits<{ changed: [] }>()

const items = ref<CprAccount[]>([])
const meta = ref<PageMeta>({ page: 1, pageSize: 50, total: 0, totalPages: 1 })
const page = ref(1)
const search = ref('')
const error = ref('')
const loading = ref(false)
const notice = ref('')
const pages = computed(() => Math.max(1, meta.value.totalPages))

async function load() {
  loading.value = true
  error.value = ''
  try {
    const r = await api.cprAccounts({ page: page.value, pageSize: 50, search: search.value })
    items.value = r.items
    meta.value = r.page
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    loading.value = false
  }
}

async function reimport(a: CprAccount) {
  if (a.localAccountId === null) return
  if (!confirm(`将重新授权并导入 ${a.email}（会向授权站提交该账号，并更新 cpr 中的同一账号）。继续？`)) return
  if (!confirmRunSettings()) return
  error.value = ''
  notice.value = ''
  try {
    await api.startJob({ accountIds: [a.localAccountId] })
    notice.value = `已开始导入 ${a.email}，进度见上方「运行」日志`
    emit('changed')
  } catch (e) {
    error.value = (e as Error).message
  }
}

watch(search, () => { page.value = 1; void load() })
watch(page, load)
watch(() => props.refreshKey, load)
onMounted(load)
</script>

<template>
  <section class="card">
    <div class="row" style="margin-bottom: 8px">
      <h2 style="margin: 0">cpr 中的全部账号（共 {{ meta.total }}）</h2>
      <input v-model.lazy="search" placeholder="搜索邮箱或名称" />
      <button :disabled="loading" @click="load">刷新</button>
    </div>
    <p v-if="error" class="err">{{ error }}</p>
    <p v-if="notice" class="muted">{{ notice }}</p>
    <table>
      <thead><tr><th>邮箱</th><th>名称</th><th>套餐</th><th>状态</th><th>启用</th><th>RT</th><th>添加时间</th><th>操作</th></tr></thead>
      <tbody>
        <tr v-for="a in items" :key="a.id">
          <td>{{ a.email ?? '—' }}</td>
          <td>{{ a.name }}</td>
          <td>{{ a.planType }}</td>
          <td>
            <span class="badge" :class="{ imported: a.status === 'normal', auth_failed: a.status === 'error' }">{{ a.status }}</span>
            <div v-if="a.errorReason" class="err" :title="a.errorReason"><strong>{{ reasonLabel(a.errorReason) }}</strong></div>
            <div v-if="a.errorMessage" class="err">{{ a.errorMessage }}</div>
          </td>
          <td>{{ a.enabled ? '是' : '否' }}</td>
          <td>{{ a.hasRefreshToken ? '有' : '无' }}</td>
          <td class="muted">{{ formatCst(a.addedAt) }}</td>
          <td>
            <button v-if="a.localAccountId !== null" :disabled="locked" :title="locked ? '任务运行中' : `本地账号状态：${a.localStatus}`" @click="reimport(a)">导入</button>
            <span v-else class="muted">—</span>
          </td>
        </tr>
        <tr v-if="!items.length"><td colspan="8" class="muted">{{ loading ? '加载中…' : 'cpr 中暂无账号' }}</td></tr>
      </tbody>
    </table>
    <div class="row" style="margin-top: 8px">
      <button :disabled="page <= 1" @click="page -= 1">上一页</button>
      <span class="muted">第 {{ meta.page }} / {{ pages }} 页</span>
      <button :disabled="page >= pages" @click="page += 1">下一页</button>
    </div>
  </section>
</template>
