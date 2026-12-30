<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import {
  NAlert, NButton, NCard, NCheckbox, NCheckboxGroup, NInput, NInputNumber, NRadio, NRadioButton, NRadioGroup, NScrollbar,
  NSpace, NTag,
} from 'naive-ui'
import { api, type Sub2apiGroup, type Sub2apiProxy, type ImportSettings, type ProxyMode } from '../api/client'
import { confirmDialog, notify } from '../lib/feedback'
import { appState, locked } from '../stores/appState'
import { describeSettings, importSettingsState } from '../stores/importSettings'

const settings = ref<ImportSettings | null>(null)
const groups = ref<Sub2apiGroup[]>([])
const proxies = ref<Sub2apiProxy[]>([])
const filter = ref('')
const loadError = ref('')
const saving = ref(false)

const MODES: { value: ProxyMode; label: string; hint: string }[] = [
  { value: 'none', label: '不指定', hint: '新建的账号不绑定代理，由 sub2api 默认出口访问上游' },
  { value: 'fixed', label: '固定一个', hint: '所有账号绑定同一个代理' },
  { value: 'rotate', label: '轮换', hint: '在所选代理间按顺序循环；不选则在全部启用代理间轮换' },
  { value: 'least_used', label: '最少使用', hint: '每次选启用且已绑定账号数最少的代理（从所选里选，不选则从全部启用代理里选）' },
  {
    value: 'request', label: '按请求分散',
    hint: '每个新账号从所选代理中随机取 3 个（所选至少 2 个；只有 2 个时全用），不同请求走在途较少的代理。仅对 OpenAI OAuth 账号有效。同账号多 IP 可能增加异常验证和限流风险',
  },
]

const shownProxies = computed(() => {
  const q = filter.value.trim().toLowerCase()
  return proxies.value.filter((p) => !q || p.name.toLowerCase().includes(q) || p.endpoint.toLowerCase().includes(q) || p.id.includes(q))
})
const needPick = computed(() => settings.value != null && settings.value.proxyMode !== 'none')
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
    const o = await api.sub2apiOptions()
    groups.value = o.groups
    proxies.value = o.proxies
  } catch (e) {
    loadError.value = `加载 sub2api 选项失败：${(e as Error).message}`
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
const rateMultiplier = computed({
  get: () => settings.value?.rateMultiplier ?? null,
  set: (v: number | null) => { if (settings.value) settings.value.rateMultiplier = v },
})
const priority = computed({
  get: () => settings.value?.priority ?? null,
  set: (v: number | null) => { if (settings.value) settings.value.priority = v },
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
    <n-card title="登录通道">
      <n-radio-group v-model:value="settings.authProvider">
        <n-radio-button value="convert" label="转换站（协议登录）" />
        <n-radio-button value="session" label="Session Studio（失效重登）" />
      </n-radio-group>
      <p class="muted" style="margin-bottom: 0">
        转换站：用 sub2api 里的 <code>ws_</code> 代理登录，一个邮箱导出全部工作空间。
        Session Studio：用站点自己的出口登录，不使用代理池；一次登录只得到一个工作空间；需要邮箱验证码或手机验证的账号会失败。
        选转换站时，报 Turnstile 失败的账号自动改用 Session Studio 再授权一次。
        保存后，下一批账号起生效。
      </p>
    </n-card>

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
      <span v-else class="muted">sub2api 中没有 openai 分组</span>
      <p class="muted">不选分组：新建的账号不加入任何分组。已有账号（同邮箱、同工作空间）只更新凭据，不改分组。</p>
      <n-space align="center" :size="20">
        <label>并发上限 <n-input-number v-model:value="concurrency" :min="1" clearable placeholder="沿用转换站" style="width: 140px" /></label>
        <label>优先级 <n-input-number v-model:value="priority" :min="1" clearable placeholder="沿用转换站" style="width: 140px" /></label>
        <label>账号倍率 <n-input-number v-model:value="rateMultiplier" :min="0" :step="0.1" clearable placeholder="沿用转换站" style="width: 140px" /></label>
      </n-space>
      <p class="muted" style="margin-bottom: 0">留空表示沿用转换站导出的值。并发上限、优先级、账号倍率只对本次新建的账号生效。每次导入后，账号的模型白名单都会改成上游支持的全部模型。</p>
    </n-card>

    <n-card title="出口代理（IP）">
      <n-checkbox v-model:checked="settings.reuseProxy">同邮箱在 sub2api 里已有账号并绑定了代理时，复用它</n-checkbox>
      <p class="muted">
        按邮箱在 sub2api 中查找已有账号。找到已绑定且仍启用的代理，新建的账号就沿用它，不再按下面的策略选，也不推进轮换。
        代理已停用或已不存在时，改按下面的策略选。首次导入的邮箱没有已有代理，按策略选。已有账号更新凭据时，代理保持不变。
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

    <n-card title="free 空间">
      <n-checkbox v-model:checked="settings.cleanupFree">导入时丢弃 free 空间的账号</n-checkbox>
      <p class="muted" style="margin-bottom: 0">
        转换站会为一个邮箱导出每个工作空间的账号。开启后，计划类型为 free 的账号不导入 sub2api。
        一个邮箱的全部空间都是 free 时，不导入任何账号，本地状态记为「仅 free，未导入」。
        不会删除 sub2api 中已有的账号。
      </p>
    </n-card>

    <n-card title="连接与视频">
      <n-checkbox v-model:checked="settings.enableWsAndAudio">导入后开启 WS mode ctx_pool 和读取视频原声</n-checkbox>
      <p class="muted" style="margin-bottom: 0">
        开启原声后，视频音轨不可用时请求会报错。只影响之后导入的账号，已有账号不变。
      </p>
    </n-card>

    <n-card title="凭证运营">
      <n-checkbox v-model:checked="settings.registerCredentialOps">导入后把密码与 2FA 密钥登记到 sub2api 的凭证运营</n-checkbox>
      <p class="muted" style="margin-bottom: 0">
        登记后，sub2api 加密保存密码与 2FA 密钥，并开启令牌巡检和自动重登。同邮箱的每个工作空间账号各登记一次；
        已有账号更新凭据时也会登记。sub2api 需要先在「凭证运营」页初始化凭据加密，否则登记失败，只在运行日志里提示，不影响导入。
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
