<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import {
  NAlert, NButton, NCard, NCheckbox, NCheckboxGroup, NInput, NInputNumber, NRadio, NRadioButton, NRadioGroup, NScrollbar,
  NSpace, NSwitch, NTag,
} from 'naive-ui'
import { api, type CprGroup, type CprProxy, type ImportSettings, type ProxyMode } from '../api/client'
import { confirmDialog, notify } from '../lib/feedback'
import { appState, locked } from '../stores/appState'
import { describeSettings, importSettingsState } from '../stores/importSettings'

const settings = ref<ImportSettings | null>(null)
const groups = ref<CprGroup[]>([])
const proxies = ref<CprProxy[]>([])
const filter = ref('')
const loadError = ref('')
const saving = ref(false)

const MODES: { value: ProxyMode; label: string; hint: string }[] = [
  { value: 'none', label: '不指定', hint: '使用 cpr 默认出口' },
  { value: 'fixed', label: '固定一个', hint: '所有账号绑定同一个代理' },
  { value: 'rotate', label: '轮换', hint: '在所选代理间按顺序循环；不选则在全部启用代理间轮换' },
  { value: 'least_used', label: '最少使用', hint: '每次选启用且已绑定账号数最少的代理（从所选里选，不选则从全部启用代理里选）' },
]

const shownProxies = computed(() => {
  const q = filter.value.trim().toLowerCase()
  return proxies.value.filter((p) => !q || p.name.toLowerCase().includes(q) || p.endpoint.toLowerCase().includes(q) || p.id.includes(q))
})
const needPick = computed(() => settings.value != null && settings.value.proxyMode !== 'none')
const noGroup = computed(() => !settings.value?.groupIds.length)
const dirty = computed(
  () => !!settings.value && !!importSettingsState.saved && JSON.stringify(settings.value) !== JSON.stringify(importSettingsState.saved),
)
const summary = computed(() => describeSettings(importSettingsState.saved))

async function load() {
  loadError.value = ''
  try {
    const s = await api.getSettings()
    settings.value = structuredClone(s)
    importSettingsState.saved = s
  } catch (e) {
    loadError.value = (e as Error).message
    return
  }
  try {
    const o = await api.cprOptions()
    groups.value = o.groups
    proxies.value = o.proxies
  } catch (e) {
    loadError.value = `加载 cpr 选项失败：${(e as Error).message}`
  }
}

function pickFixed(id: string) {
  if (settings.value) settings.value.proxyIds = [id]
}

async function save() {
  if (!settings.value) return
  saving.value = true
  try {
    const saved = await api.saveSettings(settings.value)
    importSettingsState.saved = saved
    settings.value = structuredClone(saved)
    notify.success('已保存，下次导入起生效')
  } catch (e) {
    notify.error((e as Error).message)
  } finally {
    saving.value = false
  }
}

const concurrency = computed({
  get: () => settings.value?.concurrencyLimit ?? null,
  set: (v: number | null) => { if (settings.value) settings.value.concurrencyLimit = v },
})

// 运行按钮据此提醒「运行用的是已保存配置」；离开页面后草稿丢失，标记必须清掉
watch(dirty, (v) => { importSettingsState.dirty = v }, { immediate: true })
onBeforeUnmount(() => { importSettingsState.dirty = false })
onBeforeRouteLeave(async () => {
  if (!dirty.value) return true
  return confirmDialog({ title: '有未保存的修改', content: '离开后修改会丢失。继续离开？', positiveText: '离开' })
})
watch(() => appState.version, () => { if (!dirty.value) void load() })
onMounted(load)
</script>

<template>
  <n-alert v-if="loadError" type="error" :show-icon="false">{{ loadError }}</n-alert>

  <template v-if="settings">
    <n-card title="导入到哪些分组">
      <n-space v-if="groups.length" vertical>
        <n-checkbox-group v-model:value="settings.groupIds">
          <n-space>
            <n-checkbox v-for="g in groups" :key="g.id" :value="g.id">
              {{ g.name }}<span v-if="!g.enabled" class="muted">（已停用）</span>
            </n-checkbox>
          </n-space>
        </n-checkbox-group>
      </n-space>
      <span v-else class="muted">cpr 中没有分组</span>
      <p class="muted">不选分组：新账号不分组，权重、并发、启用使用 cpr 默认值（下面三项不生效，因为 cpr 要求它们与分组一起提交）。</p>
      <n-space align="center" :size="20" :style="{ opacity: noGroup ? 0.5 : 1 }">
        <label><n-switch v-model:value="settings.enabled" :disabled="noGroup" /> 导入后启用</label>
        <label>权重 <n-input-number v-model:value="settings.weight" :min="1" :max="100" :disabled="noGroup" style="width: 110px" /></label>
        <label>并发上限 <n-input-number v-model:value="concurrency" :min="1" clearable placeholder="继承" :disabled="noGroup" style="width: 120px" /></label>
      </n-space>
    </n-card>

    <n-card title="出口代理（IP）">
      <n-checkbox v-model:checked="settings.reuseProxy">账号在 cpr 里已有出口代理时，复用它</n-checkbox>
      <p class="muted">
        按邮箱在 cpr 中查找已有账号（含旧的 free 账号）。找到已绑定且仍启用的代理就直接使用，不再按下面的策略选，也不推进轮换。
        代理已停用或已不存在时，改按下面的策略选。首次导入的账号没有已有代理，按策略选。
      </p>
      <n-radio-group v-model:value="settings.proxyMode">
        <n-radio-button v-for="m in MODES" :key="m.value" :value="m.value" :label="m.label" :title="m.hint" />
      </n-radio-group>
      <p class="muted">{{ MODES.find((m) => m.value === settings!.proxyMode)?.hint }}</p>
      <template v-if="needPick">
        <n-space align="center" style="margin-bottom: 8px">
          <n-input v-model:value="filter" placeholder="搜索名称或 IP" clearable style="width: 240px" />
          <span class="muted">已选 {{ settings.proxyIds.length }} / {{ proxies.length }}</span>
          <template v-if="settings.proxyMode !== 'fixed'">
            <n-button size="small" @click="settings.proxyIds = shownProxies.filter((p) => p.enabled).map((p) => p.id)">选中当前列表的启用项</n-button>
            <n-button size="small" @click="settings.proxyIds = []">清空</n-button>
          </template>
        </n-space>
        <n-scrollbar style="max-height: 280px" class="proxy-box">
          <div v-for="p in shownProxies" :key="p.id" class="proxy-row">
            <n-radio v-if="settings.proxyMode === 'fixed'" :checked="settings.proxyIds[0] === p.id" @update:checked="pickFixed(p.id)" />
            <n-checkbox
              v-else :checked="settings.proxyIds.includes(p.id)"
              @update:checked="(v: boolean) => (settings!.proxyIds = v ? [...settings!.proxyIds, p.id] : settings!.proxyIds.filter((x) => x !== p.id))"
            />
            <span>{{ p.name }}</span>
            <code class="mono">{{ p.endpoint.replace(/^[a-z0-9+.-]+:\/\//i, '') }}</code>
            <span class="muted">{{ p.endpoint.split('://')[0] }} · 已绑定 {{ p.accountCount }} 个账号</span>
            <n-tag v-if="!p.enabled" size="small" type="warning">已停用</n-tag>
          </div>
        </n-scrollbar>
      </template>
    </n-card>

    <n-card title="工作空间与清理">
      <n-checkbox v-model:checked="settings.pinWorkspace">重新导入时固定工作空间</n-checkbox>
      <p class="muted">
        账号属于多个工作空间（个人、Team）时，两次授权可能选中不同空间，cpr 会当作两个账号而重复。
        开启后，重新导入会把上次记录的空间 ID 传给授权站。守护的自动模式要求开启本项。
        首次导入没有记录，不受影响。（该做法尚未用真实账号验证）
      </p>
      <n-checkbox v-model:checked="settings.cleanupFree">导入后自动清理 free 账号</n-checkbox>
      <p class="muted" style="margin-bottom: 0">
        导入成功后读取 cpr 中同邮箱的账号：新账号是 free 时，从 cpr 删除它，本地状态记为「仅 free，未导入」；
        新账号不是 free 时，删除同邮箱的 free 账号。删除不可恢复。只处理本次导入的邮箱，不清理历史数据。
        无法确定新账号是哪一条时不删除。
      </p>
    </n-card>

    <n-card class="save-bar" size="small" content-style="display:flex;align-items:center;gap:12px">
      <span class="muted">已保存：{{ summary }}</span>
      <n-tag v-if="dirty" type="warning" size="small">有未保存的修改</n-tag>
      <span style="flex: 1" />
      <span v-if="locked" class="muted">任务运行中，暂不能修改</span>
      <n-button type="primary" :loading="saving" :disabled="locked || !dirty" @click="save">保存配置</n-button>
    </n-card>
  </template>
</template>

<style scoped>
.proxy-box { border: 1px solid var(--n-border-color, rgba(127, 127, 127, .3)); border-radius: 6px; padding: 4px 8px; }
.proxy-row { display: flex; align-items: center; gap: 8px; padding: 4px 0; font-size: 13px; }
.save-bar { position: sticky; bottom: 0; z-index: 5; }
</style>
