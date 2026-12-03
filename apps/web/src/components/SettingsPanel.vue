<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { api, type CprGroup, type CprProxy, type ImportSettings, type ProxyMode } from '../api/client'
import { describeSettings, importSettingsState } from '../stores/importSettings'

defineProps<{ locked: boolean }>()

const settings = ref<ImportSettings | null>(null)
const groups = ref<CprGroup[]>([])
const proxies = ref<CprProxy[]>([])
const filter = ref('')
const message = ref('')
const error = ref('')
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
const needPick = computed(() => settings.value?.proxyMode === 'fixed' || settings.value?.proxyMode === 'rotate' || settings.value?.proxyMode === 'least_used')

async function load() {
  loadError.value = ''
  try {
    const [s, o] = await Promise.all([api.getSettings(), api.cprOptions()])
    settings.value = structuredClone(s)
    importSettingsState.saved = s
    groups.value = o.groups
    proxies.value = o.proxies
  } catch (e) {
    loadError.value = (e as Error).message
    if (!settings.value) {
      const s = await api.getSettings().catch(() => null)
      settings.value = s ? structuredClone(s) : null
      importSettingsState.saved = s
    }
  }
}

function toggle(list: string[], id: string) {
  const i = list.indexOf(id)
  if (i >= 0) list.splice(i, 1)
  else list.push(id)
}

function pickFixed(id: string) {
  if (settings.value) settings.value.proxyIds = [id]
}

async function save() {
  if (!settings.value) return
  saving.value = true
  message.value = ''
  error.value = ''
  try {
    const saved = await api.saveSettings(settings.value)
    importSettingsState.saved = saved
    settings.value = structuredClone(saved)
    message.value = '已保存，下次导入起生效'
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    saving.value = false
  }
}

const dirty = computed(
  () => !!settings.value && !!importSettingsState.saved && JSON.stringify(settings.value) !== JSON.stringify(importSettingsState.saved),
)
watch(dirty, (v) => { importSettingsState.dirty = v }, { immediate: true })
const summary = computed(() => describeSettings(importSettingsState.saved))

onMounted(load)
</script>

<template>
  <details class="card">
    <summary>
      <strong>导入配置</strong>
      <span class="muted">已保存：{{ summary }}</span>
      <span v-if="dirty" class="badge import_unknown">有未保存的修改</span>
    </summary>
    <p v-if="loadError" class="err">加载 cpr 选项失败：{{ loadError }}</p>
    <div v-if="settings" style="margin-top: 12px; display: grid; gap: 14px">
      <div>
        <h2>导入到哪些分组</h2>
        <div class="row">
          <label v-for="g in groups" :key="g.id">
            <input type="checkbox" :checked="settings.groupIds.includes(g.id)" @change="toggle(settings.groupIds, g.id)" />
            {{ g.name }}<span v-if="!g.enabled" class="muted">（已停用）</span>
          </label>
          <span v-if="!groups.length" class="muted">cpr 中没有分组</span>
        </div>
        <p class="muted">不选分组：新账号不分组，权重、并发、启用使用 cpr 默认值（下面三项不生效，因为 cpr 要求它们与分组一起提交）。</p>
        <div class="row" :style="{ opacity: settings.groupIds.length ? 1 : 0.5 }">
          <label><input v-model="settings.enabled" type="checkbox" :disabled="!settings.groupIds.length" /> 导入后启用</label>
          <label>权重 <input v-model.number="settings.weight" type="number" min="1" max="100" style="width: 70px" :disabled="!settings.groupIds.length" /></label>
          <label>
            并发上限
            <input
              :value="settings.concurrencyLimit ?? ''" type="number" min="1" placeholder="继承" style="width: 80px"
              :disabled="!settings.groupIds.length"
              @input="settings.concurrencyLimit = ($event.target as HTMLInputElement).value ? Number(($event.target as HTMLInputElement).value) : null"
            />
          </label>
        </div>
      </div>

      <div>
        <h2>出口代理（IP）</h2>
        <label>
          <input v-model="settings.reuseProxy" type="checkbox" />
          账号在 cpr 里已有出口代理时，复用它
        </label>
        <p class="muted">
          按邮箱在 cpr 中查找已有账号（含旧的 free 账号）。找到已绑定且仍启用的代理就直接使用，不再按下面的策略选，也不推进轮换。
          代理已停用或已不存在时，改按下面的策略选。首次导入的账号没有已有代理，按策略选。
        </p>
        <div class="row">
          <label v-for="m in MODES" :key="m.value" :title="m.hint">
            <input v-model="settings.proxyMode" type="radio" :value="m.value" /> {{ m.label }}
          </label>
        </div>
        <p class="muted">{{ MODES.find((m) => m.value === settings!.proxyMode)?.hint }}</p>
        <template v-if="needPick">
          <div class="row" style="margin-bottom: 6px">
            <input v-model="filter" placeholder="搜索名称或 IP" />
            <span class="muted">已选 {{ settings.proxyIds.length }} / {{ proxies.length }}</span>
            <button v-if="settings.proxyMode !== 'fixed'" @click="settings.proxyIds = shownProxies.filter((p) => p.enabled).map((p) => p.id)">选中当前列表的启用项</button>
            <button v-if="settings.proxyMode !== 'fixed'" @click="settings.proxyIds = []">清空</button>
          </div>
          <div style="max-height: 220px; overflow: auto; border: 1px solid #c8ccd2; border-radius: 6px; padding: 6px">
            <label v-for="p in shownProxies" :key="p.id" style="display: block; font-size: 13px">
              <input
                v-if="settings.proxyMode === 'fixed'" type="radio" name="fixedProxy"
                :checked="settings.proxyIds[0] === p.id" @change="pickFixed(p.id)"
              />
              <input
                v-else type="checkbox" :checked="settings.proxyIds.includes(p.id)"
                @change="toggle(settings.proxyIds, p.id)"
              />
              {{ p.name }}
              <code>{{ p.endpoint.replace(/^[a-z0-9+.-]+:\/\//i, '') }}</code>
              <span class="muted">{{ p.endpoint.split('://')[0] }} ·已绑定 {{ p.accountCount }} 个账号{{ p.enabled ? '' : '，已停用' }}</span>
            </label>
          </div>
        </template>
      </div>

      <div>
        <h2>工作空间</h2>
        <label>
          <input v-model="settings.pinWorkspace" type="checkbox" />
          重新导入时固定工作空间
        </label>
        <p class="muted">
          账号属于多个工作空间（个人、Team）时，两次授权可能选中不同空间，cpr 会当作两个账号而重复。
          开启后，重新导入会把上次记录的空间 ID 传给授权站。守护的自动模式要求开启本项。
          首次导入没有记录，不受影响。（该做法尚未用真实账号验证）
        </p>
        <label>
          <input v-model="settings.cleanupFree" type="checkbox" />
          导入后自动清理 free 账号
        </label>
        <p class="muted">
          导入成功后读取 cpr 中同邮箱的账号：新账号是 free 时，从 cpr 删除它，本地状态记为「仅 free，未导入」；
          新账号不是 free 时，删除同邮箱的 free 账号。删除不可恢复。只处理本次导入的邮箱，不清理历史数据。
          无法确定新账号是哪一条时不删除。
        </p>
      </div>

      <div class="row">
        <button class="primary" :disabled="saving || locked || !dirty" @click="save">保存配置</button>
        <span v-if="locked" class="muted">任务运行中，暂不能修改</span>
        <span v-if="message" class="muted">{{ message }}</span>
        <span v-if="error" class="err">{{ error }}</span>
      </div>
    </div>
  </details>
</template>
