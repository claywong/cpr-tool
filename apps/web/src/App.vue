<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ApiError, api, setToken, type Account, type Health } from './api/client'
import AccountTable from './components/AccountTable.vue'
import ImportPanel from './components/ImportPanel.vue'
import RunPanel from './components/RunPanel.vue'

const health = ref<Health | null>(null)
const items = ref<Account[]>([])
const counts = ref<Record<string, number>>({})
const filter = ref('')
const needToken = ref(false)
const tokenInput = ref('')
let timer = 0

async function refresh() {
  try {
    const [h, list] = await Promise.all([api.health(), api.accounts({ status: filter.value, pageSize: 200 })])
    health.value = h
    items.value = list.items
    counts.value = list.counts
    needToken.value = false
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) needToken.value = true
  }
}

function saveToken() {
  setToken(tokenInput.value)
  void refresh()
}

watch(filter, refresh)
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
      <ImportPanel @imported="refresh" />
      <RunPanel :running-job-id="health?.runningJobId ?? null" @changed="refresh" />
      <AccountTable
        v-model:filter="filter"
        :items="items"
        :counts="counts"
        :locked="health?.runningJobId != null"
        @changed="refresh"
      />
    </template>
  </div>
</template>
