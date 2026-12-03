<script setup lang="ts">
import { computed, h, onBeforeUnmount, onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import {
  NAlert, NButton, NCard, NCheckbox, NCheckboxGroup, NDataTable, NInputNumber, NRadioButton, NRadioGroup, NSpace, NSwitch,
  type DataTableColumns,
} from 'naive-ui'
import { api, type GuardCandidate, type GuardEvent, type GuardInfo, type GuardSettings, type GuardTick } from '../api/client'
import { confirmDialog, notify } from '../lib/feedback'
import { formatCst } from '../lib-time'
import { importSettingsState, loadSavedSettings, reasonLabel } from '../stores/importSettings'

const info = ref<GuardInfo | null>(null)
const draft = ref<GuardSettings | null>(null)
const tick = ref<GuardTick | null>(null)
const busy = ref(false)
let timer = 0

const REASONS = ['access_token_expired', 'credential_expired', 'credential_invalid']
const DECISION: Record<string, string> = {
  would_reimport: '将会重新导入（干跑）', triggered: '已触发重新导入', alert_only: '仅告警（需人工）',
  ignored_reason: '原因不在自动名单', no_local: '本地没有该账号', paused_duplicate: '已暂停（cpr 中有重复）',
  gave_up: '已放弃（多次未恢复）', cooldown: '冷却中', limit: '超出上限/任务忙',
}
const EVENT: Record<string, string> = {
  would_reimport: '干跑：将重新导入', trigger: '触发重新导入', reimported: '重新导入成功', reimport_failed: '重新导入失败',
  check: '检查完成', alert: '告警', busy: '任务忙，跳过', auto_disabled: '守护已自动关闭', error: '检查出错',
}

const pinOn = computed(() => importSettingsState.saved?.pinWorkspace === true)
const dirty = computed(() => !!draft.value && !!info.value && JSON.stringify(draft.value) !== JSON.stringify(info.value.settings))
const shown = computed(() => tick.value ?? info.value?.status.lastResult ?? null)

async function load() {
  try {
    const i = await api.guard()
    info.value = i
    if (!draft.value || !dirty.value) draft.value = structuredClone(i.settings)
  } catch (e) {
    notify.error((e as Error).message)
  }
}

async function save() {
  if (!draft.value) return
  busy.value = true
  try {
    await api.saveGuard(draft.value)
    notify.success('守护配置已保存')
    draft.value = null
    await load()
  } catch (e) {
    notify.error((e as Error).message)
  } finally {
    busy.value = false
  }
}

async function check() {
  if (info.value?.settings.mode === 'auto' && info.value.settings.enabled) {
    const ok = await confirmDialog({ content: '守护处于自动模式，立即检查会真实触发重新导入（向授权站提交账号）。继续？', danger: true })
    if (!ok) return
  }
  busy.value = true
  try {
    tick.value = await api.guardCheck()
    await load()
  } catch (e) {
    notify.error((e as Error).message)
  } finally {
    busy.value = false
  }
}

const candidateColumns: DataTableColumns<GuardCandidate> = [
  { title: '邮箱', key: 'email', minWidth: 220 },
  { title: 'error 原因', key: 'reason', width: 150, render: (c) => reasonLabel(c.reason) || '—' },
  { title: '决定', key: 'decision', width: 190, render: (c) => DECISION[c.decision] ?? c.decision },
  { title: '说明', key: 'detail', render: (c) => h('span', { class: 'muted' }, c.detail) },
]
const eventColumns: DataTableColumns<GuardEvent> = [
  { title: '时间', key: 'at', width: 170, render: (e) => h('span', { class: 'muted' }, formatCst(e.at)) },
  { title: '事件', key: 'kind', width: 170, render: (e) => EVENT[e.kind] ?? e.kind },
  { title: '邮箱', key: 'email', minWidth: 200, render: (e) => e.email ?? '—' },
  { title: '原因', key: 'reason', width: 150, render: (e) => reasonLabel(e.reason) || '—' },
  { title: '说明', key: 'message', render: (e) => h('span', { class: 'muted' }, e.message ?? '') },
]

onMounted(() => { void load(); void loadSavedSettings(); timer = window.setInterval(load, 10_000) })
onBeforeUnmount(() => window.clearInterval(timer))
</script>

<template>
  <n-card title="守护：定期检查 cpr，凭据失效且本地有账号时自动重新导入">
    <p class="muted" style="margin-top: 0">
      只处理「访问令牌过期、凭据过期、凭据无效」。被封和未验证只告警。同一账号最多自动尝试 3 次（间隔 30 分钟、2 小时、6 小时）。
      默认关闭，默认干跑（只记录不执行）。
    </p>
    <n-space v-if="draft" vertical :size="14">
      <n-space align="center" :size="20">
        <label><n-switch v-model:value="draft.enabled" /> 启用守护</label>
        <n-radio-group v-model:value="draft.mode">
          <n-radio-button value="dry_run">干跑（只记录）</n-radio-button>
          <n-radio-button value="auto">自动重新导入</n-radio-button>
        </n-radio-group>
      </n-space>
      <n-alert v-if="draft.mode === 'auto' && !pinOn" type="warning" :show-icon="false">
        自动模式要求先在 <router-link :to="{ name: 'settings' }">导入配置</router-link> 开启并保存「固定工作空间」。
      </n-alert>
      <n-space align="center" :size="20">
        <label>检查间隔（分钟）<n-input-number v-model:value="draft.intervalMinutes" :min="5" :max="1440" style="width: 120px" /></label>
        <label>每轮最多（个）<n-input-number v-model:value="draft.perRoundLimit" :min="1" :max="20" style="width: 110px" /></label>
        <label>每天最多（次）<n-input-number v-model:value="draft.dailyLimit" :min="1" :max="200" style="width: 110px" /></label>
      </n-space>
      <n-space align="center">
        <span class="muted">自动处理的原因：</span>
        <n-checkbox-group v-model:value="draft.reasons">
          <n-space><n-checkbox v-for="r in REASONS" :key="r" :value="r" :label="reasonLabel(r)" /></n-space>
        </n-checkbox-group>
      </n-space>
      <n-space align="center">
        <n-button type="primary" :loading="busy" :disabled="!dirty" @click="save">保存守护配置</n-button>
        <n-button :disabled="busy" @click="check">立即检查一次</n-button>
        <span v-if="info" class="muted">
          上次检查：{{ info.status.lastTickAt ? formatCst(info.status.lastTickAt) : '尚未检查' }}；下次：{{ formatCst(info.status.nextTickAt) }}（东八区）
        </span>
      </n-space>
    </n-space>
  </n-card>

  <n-card v-if="shown" :title="`最近一次检查（${formatCst(shown.at)}，${shown.mode === 'auto' ? '自动' : '干跑'}）：cpr 共 ${shown.checked} 个账号，error ${shown.errorCount} 个`">
    <n-alert v-if="shown.skippedReason" type="warning" :show-icon="false" style="margin-bottom: 10px">{{ shown.skippedReason }}</n-alert>
    <n-data-table :columns="candidateColumns" :data="shown.candidates" :row-key="(c: GuardCandidate) => c.cprAccountId" :bordered="false" size="small" />
  </n-card>

  <n-card title="守护日志（最近 100 条）">
    <n-data-table :columns="eventColumns" :data="info?.events ?? []" :row-key="(e: GuardEvent) => e.id" :bordered="false" size="small" :max-height="480" />
  </n-card>
</template>
