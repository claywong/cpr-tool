<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ApiError, api, setToken, type Account, type Health } from './api/client'
import AccountTable from './components/AccountTable.vue'
import CprAccounts from './components/CprAccounts.vue'
import GuardPanel from './components/GuardPanel.vue'
import ImportPanel from './components/ImportPanel.vue'
import RunPanel from './components/RunPanel.vue'
import SettingsPanel from './components/SettingsPanel.vue'

const PAGE_SIZE = 50
const health = ref<Health | null>(null)
const items = ref<Account[]>([])
const counts = ref<Record<string, number>>({})
const total = ref(0)
const filter = ref('')
const search = ref('')
const page = ref(1)
const tab = ref<'local' | 'cpr' | 'guard'>('local')
const cprRefresh = ref(0)
const needToken = ref(false)
const tokenInput = ref('')
let timer = 0

async function refresh() {
  try {
    const [h, list] = await Promise.all([
      api.health(),
      api.accounts({ status: filter.value, search: search.value, page: page.value, pageSize: PAGE_SIZE }),
    ])
    health.value = h
    items.value = list.items
    counts.value = list.counts
    total.value = list.total
    needToken.value = false
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) needToken.value = true
  }
}

function onChanged() {
  void refresh()
  cprRefresh.value += 1
}

function saveToken() {
  setToken(tokenInput.value)
  void refresh()
}

watch([filter, search], () => { page.value = 1; void refresh() })
watch(page, refresh)
onMounted(() => { void refresh(); timer = window.setInterval(refresh, 5000) })
onBeforeUnmount(() => window.clearInterval(timer))
</script>

<template>
  <div class="wrap">
    <div class="row">
      <h1>cpr-tool</h1>
      <span class="grow" />
      <span v-if="health" class="muted">
        <span class="dot" :class="health.cpr.ok ? 'ok' : 'bad'" />cpr：{{ health.cpr.ok ? '已连接' : health.cpr.message }}
      </span>
    </div>

    <section v-if="needToken" class="card">
      <h2>需要访问令牌</h2>
      <div class="row">
        <input v-model="tokenInput" type="password" placeholder="TOOL_TOKEN" />
        <button class="primary" @click="saveToken">确定</button>
      </div>
    </section>

    <template v-else>
      <ImportPanel :locked="health?.runningJobId != null" @imported="onChanged" />
      <SettingsPanel :locked="health?.runningJobId != null" />
      <RunPanel :running-job-id="health?.runningJobId ?? null" @changed="onChanged" />
      <div class="row tabs">
        <button :class="{ primary: tab === 'local' }" @click="tab = 'local'">本地账号</button>
        <button :class="{ primary: tab === 'cpr' }" @click="tab = 'cpr'">cpr 中的全部账号</button>
        <button :class="{ primary: tab === 'guard' }" @click="tab = 'guard'">守护</button>
      </div>
      <AccountTable
        v-if="tab === 'local'"
        v-model:filter="filter"
        v-model:search="search"
        v-model:page="page"
        :items="items"
        :counts="counts"
        :page-size="PAGE_SIZE"
        :total="total"
        :locked="health?.runningJobId != null"
        @changed="onChanged"
      />
      <CprAccounts v-else-if="tab === 'cpr'" :refresh-key="cprRefresh" :locked="health?.runningJobId != null" @changed="onChanged" />
      <GuardPanel v-else />
    </template>
  </div>
</template>
