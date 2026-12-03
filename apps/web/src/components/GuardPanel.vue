<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { api, type GuardInfo, type GuardSettings, type GuardTick } from '../api/client'
import { formatCst } from '../lib-time'
import { importSettingsState, reasonLabel } from '../stores/importSettings'

const info = ref<GuardInfo | null>(null)
const draft = ref<GuardSettings | null>(null)
const tick = ref<GuardTick | null>(null)
const message = ref('')
const error = ref('')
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
    error.value = (e as Error).message
  }
}

async function save() {
  if (!draft.value) return
  error.value = ''
  message.value = ''
  busy.value = true
  try {
    await api.saveGuard(draft.value)
    message.value = '已保存'
    draft.value = null
    await load()
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    busy.value = false
  }
}

async function check() {
  if (info.value?.settings.mode === 'auto' && info.value.settings.enabled) {
    if (!confirm('守护处于自动模式，立即检查会真实触发重新导入（向授权站提交账号）。继续？')) return
  }
  error.value = ''
  busy.value = true
  try {
    tick.value = await api.guardCheck()
    await load()
  } catch (e) {
    error.value = (e as Error).message
  } finally {
    busy.value = false
  }
}

function toggle(list: string[], v: string) {
  const i = list.indexOf(v)
  if (i >= 0) list.splice(i, 1)
  else list.push(v)
}

onMounted(() => { void load(); timer = window.setInterval(load, 10_000) })
onBeforeUnmount(() => window.clearInterval(timer))
</script>

<template>
  <section class="card">
    <h2>守护：定期检查 cpr，凭据失效且本地有账号时自动重新导入</h2>
    <p class="muted">
      只处理「访问令牌过期、凭据过期、凭据无效」。被封和未验证只告警。同一账号最多自动尝试 3 次（间隔 30 分钟、2 小时、6 小时）。
      默认关闭，默认干跑（只记录不执行）。
    </p>
    <div v-if="draft" style="display: grid; gap: 10px">
      <div class="row">
        <label><input v-model="draft.enabled" type="checkbox" /> 启用守护</label>
        <label><input v-model="draft.mode" type="radio" value="dry_run" /> 干跑（只记录）</label>
        <label><input v-model="draft.mode" type="radio" value="auto" /> 自动重新导入</label>
        <span v-if="draft.mode === 'auto' && !pinOn" class="err">自动模式需要先在「导入配置」开启并保存「固定工作空间」</span>
      </div>
      <div class="row">
        <label>检查间隔（分钟）<input v-model.number="draft.intervalMinutes" type="number" min="5" max="1440" style="width: 80px" /></label>
        <label>每轮最多 <input v-model.number="draft.perRoundLimit" type="number" min="1" max="20" style="width: 70px" /> 个</label>
        <label>每天最多 <input v-model.number="draft.dailyLimit" type="number" min="1" max="200" style="width: 70px" /> 次</label>
      </div>
      <div class="row">
        <span class="muted">自动处理的原因：</span>
        <label v-for="r in REASONS" :key="r">
          <input type="checkbox" :checked="draft.reasons.includes(r)" @change="toggle(draft.reasons, r)" /> {{ reasonLabel(r) }}
        </label>
      </div>
      <div class="row">
        <button class="primary" :disabled="busy || !dirty" @click="save">保存守护配置</button>
        <button :disabled="busy" @click="check">立即检查一次</button>
        <span v-if="info" class="muted">
          上次检查：{{ info.status.lastTickAt ? formatCst(info.status.lastTickAt) : '尚未检查' }}；下次：{{ formatCst(info.status.nextTickAt) }}（东八区）
        </span>
        <span v-if="message" class="muted">{{ message }}</span>
        <span v-if="error" class="err">{{ error }}</span>
      </div>
    </div>
  </section>

  <section v-if="shown" class="card">
    <h2>
      最近一次检查（{{ formatCst(shown.at) }}，{{ shown.mode === 'auto' ? '自动' : '干跑' }}）：cpr 共 {{ shown.checked }} 个账号，error {{ shown.errorCount }} 个
    </h2>
    <p v-if="shown.skippedReason" class="warn">{{ shown.skippedReason }}</p>
    <table>
      <thead><tr><th>邮箱</th><th>error 原因</th><th>决定</th><th>说明</th></tr></thead>
      <tbody>
        <tr v-for="c in shown.candidates" :key="c.cprAccountId">
          <td>{{ c.email }}</td>
          <td>{{ reasonLabel(c.reason) || '—' }}</td>
          <td>{{ DECISION[c.decision] ?? c.decision }}</td>
          <td class="muted">{{ c.detail }}</td>
        </tr>
        <tr v-if="!shown.candidates.length"><td colspan="4" class="muted">cpr 中没有 error 账号</td></tr>
      </tbody>
    </table>
  </section>

  <section class="card">
    <h2>守护日志（最近 100 条）</h2>
    <table>
      <thead><tr><th>时间</th><th>事件</th><th>邮箱</th><th>原因</th><th>说明</th></tr></thead>
      <tbody>
        <tr v-for="e in info?.events ?? []" :key="e.id">
          <td class="muted">{{ formatCst(e.at) }}</td>
          <td>{{ EVENT[e.kind] ?? e.kind }}</td>
          <td>{{ e.email ?? '—' }}</td>
          <td>{{ reasonLabel(e.reason) || '—' }}</td>
          <td class="muted">{{ e.message }}</td>
        </tr>
        <tr v-if="!(info?.events.length)"><td colspan="5" class="muted">暂无日志</td></tr>
      </tbody>
    </table>
  </section>
</template>
