<script setup lang="ts">
import { computed, h, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  NAlert,
  NButton,
  NCard,
  NDataTable,
  NEmpty,
  NInput,
  NInputNumber,
  NSelect,
  NSpace,
  NSwitch,
  NTabPane,
  NTabs,
  NTag,
  type DataTableColumns,
} from 'naive-ui'
import { api, request, type Sub2apiGroup } from '../api/client'
import { confirmDialog, notify } from '../lib/feedback'
import { formatCst } from '../lib-time'
import RestockWindows, { type TimeWindow } from '../components/RestockWindows.vue'

interface Rule {
  group: string
  targetConcurrency?: number | null
  excludeDegraded?: boolean
  enabled: boolean
  min: number
  target: number
  limit: number
  price: number
  plan: number
  windows?: TimeWindow[]
  boost?: boolean
  maxConcurrency?: number
}
interface ShopConfig {
  token: string
  nickname: string
  enabled: boolean
}
interface Chosen {
  shop: string
  key: string
  title: string
}
interface Settings {
  shops: ShopConfig[]
  picks: Chosen[]
  enabled: boolean
  dryRun: boolean
  autoComplaint: boolean
  complaintThreshold: number
  budget: number
  interval: number
  rules: Rule[]
}
interface Product {
  shop: string
  priority: number
  key: string
  title: string
  minutes: number
  price: number
  stock: number
  reason: string
}
interface Order {
  id: string
  created: number
  group: string
  name: string
  amount: number
  price: number
  quantity: number
  trade: string
  url: string
  title: string
  channel: string
  state: string
  message: string
  notified: boolean
  minutes: number
  canRecheck: boolean
}
interface Status {
  settings: Settings
  perAccount: number | null
  ready: boolean
  complaintReady: boolean
  busy: boolean
  spent: number
  orders: Order[]
  products: Product[]
  lastScan: number
  decisions: Record<string, { available?: number; message: string; at: number }>
  schedule: Record<string, string>
}
interface Preview {
  available: number
  target: number
  quantity: number
  message: string
  product: Product | null
}
const preview = ref<{ key: string; result: Preview }>()
const previewKey = (rule: Rule) => JSON.stringify([rule, draft.value?.budget])
async function calculate(rule: Rule) {
  if (!draft.value || busy.value) return
  const key = previewKey(rule)
  busy.value = true
  preview.value = undefined
  try {
    const result = await request<Preview>('/api/restock/preview', {
      method: 'POST',
      body: JSON.stringify({ rule, budget: draft.value.budget }),
    })
    preview.value = { key, result }
  } catch (e) {
    notify.error((e as Error).message)
  } finally {
    busy.value = false
  }
}
const info = ref<Status>()
const draft = ref<Settings>()
const groups = ref<Sub2apiGroup[]>([])
const sources = ref([{ label: '仅用账号已有计划', value: 0 }])
const busy = ref(false)
const shopOrderUrl = 'https://wzyp.cn/order'
const tab = ref('rules')
const dirty = computed(() => JSON.stringify(info.value?.settings) !== JSON.stringify(draft.value))
const time = (ms: number) => (ms ? formatCst(new Date(ms).toISOString()) : '尚未扫描')
const cash = (n: number) => '¥' + (n / 100).toFixed(2)
function orderPrice(o: Order) {
  const quote = o.price * o.quantity
  if (!quote || quote === o.amount) return cash(o.amount)
  return (
    '标价 ' + cash(quote) + ' · 应付 ' + cash(o.amount) + '（偏差 ' + (((o.amount - quote) * 100) / quote).toFixed(2) + '%）'
  )
}
const items = computed(() => [...(info.value?.products ?? [])].sort(
    (a, b) => Number(!!a.reason) - Number(!!b.reason) || a.priority - b.priority,
  ))
const sameItem = (a: Chosen, b: Chosen) => a.shop === b.shop && a.key === b.key
const chosenIndex = (p: Chosen) => draft.value?.picks.findIndex((k) => sameItem(k, p)) ?? -1
function toggleChosen(p: Product) {
  const list = draft.value?.picks
  if (!list) return
  const i = chosenIndex(p)
  if (i >= 0) list.splice(i, 1)
  else if (list.length >= 50) notify.warning('最多选定 50 个商品')
  else list.push({ shop: p.shop, key: p.key, title: p.title })
}
function moveChosen(i: number, step: number) {
  const list = draft.value?.picks
  if (!list || i + step < 0 || i + step >= list.length) return
  list.splice(i + step, 0, ...list.splice(i, 1))
}
// 与服务端规则一致：商品编号一致且标题未变才有效。
function chosenState(k: Chosen) {
  const p = info.value?.products.find((x) => sameItem(x, k))
  if (!p) return { type: 'error' as const, text: '失效：最近一次扫描中没有该商品' }
  if (p.title !== k.title) return { type: 'error' as const, text: '失效：标题已变化，请重新选定' }
  if (p.reason) return { type: 'warning' as const, text: '暂不可买：' + p.reason }
  return { type: 'success' as const, text: '有效' }
}
const chosenRows = computed(() => (draft.value?.picks ?? []).map((k) => ({ ...k, state: chosenState(k) })))
const cols: DataTableColumns<Product> = [
  { title: '店铺', key: 'shop', width: 80 },
  {
    title: '商品标题',
    key: 'title',
    minWidth: 300,
    render: (p) =>
      h('a', { href: 'https://wzyp.cn/item/' + encodeURIComponent(p.key), target: '_blank', rel: 'noreferrer' }, p.title),
  },
  { title: '单价', key: 'price', width: 90, render: (p) => cash(p.price) },
  { title: '库存', key: 'stock', width: 70, render: (p) => (p.stock >= 0 ? p.stock : '未知') },
  { title: '质保', key: 'minutes', width: 90, render: (p) => (p.minutes ? p.minutes + ' 分钟' : '—') },
  {
    title: '标题与库存',
    key: 'reason',
    width: 190,
    render: (p) => p.reason || h(NTag, { type: 'success', size: 'small' }, () => '候选'),
  },
  {
    title: '人工选定',
    key: 'chosen',
    width: 120,
    render: (p) => {
      const i = chosenIndex(p)
      return h(
        NButton,
        { size: 'tiny', type: i >= 0 ? 'primary' : 'default', onClick: () => toggleChosen(p) },
        () => (i >= 0 ? '#' + (i + 1) + ' 取消' : '选定'),
      )
    },
  },
]
interface LogRow {
  time: number
  level: 'info' | 'warn'
  module: string
  message: string
  fields: Record<string, unknown>
}
const logs = ref<LogRow[]>([])
const logCols: DataTableColumns<LogRow> = [
  { title: '时间', key: 'time', width: 90, render: (r) => new Date(r.time).toLocaleTimeString('zh-CN', { hour12: false }) },
  {
    title: '级别',
    key: 'level',
    width: 70,
    render: (r) => h(NTag, { type: r.level === 'warn' ? 'warning' : 'default', size: 'small' }, () => (r.level === 'warn' ? '告警' : '信息')),
  },
  { title: '模块', key: 'module', width: 80, render: (r) => (r.module === 'shop' ? '店铺' : '补货') },
  { title: '内容', key: 'message', minWidth: 260 },
  {
    title: '详情',
    key: 'fields',
    minWidth: 260,
    render: (r) =>
      h('span', { class: 'muted' }, Object.entries(r.fields).map(([k, v]) => k + '=' + (typeof v === 'object' ? JSON.stringify(v) : v)).join(' · ')),
  },
]
async function loadLogs() {
  try {
    logs.value = await request<LogRow[]>('/api/restock/logs')
  } catch (e) {
    notify.error((e as Error).message)
  }
}
watch(tab, (t) => t === 'logs' && void loadLogs())
const shopUrl = ref('')
const adding = ref(false)
async function addShop() {
  const list = draft.value?.shops
  if (!list || !shopUrl.value.trim() || adding.value) return
  adding.value = true
  try {
    const shop = await request<{ token: string; nickname: string; products: number }>('/api/restock/shops/inspect', {
      method: 'POST',
      body: JSON.stringify({ url: shopUrl.value }),
    })
    if (list.some((s) => s.token === shop.token)) return notify.warning('店铺已在清单中')
    list.push({ token: shop.token, nickname: shop.nickname, enabled: true })
    shopUrl.value = ''
    notify.success('已读取 ' + shop.nickname + '，共 ' + shop.products + ' 个商品。点击「保存策略」后生效')
  } catch (e) {
    notify.error((e as Error).message)
  } finally {
    adding.value = false
  }
}
function moveShop(i: number, step: number) {
  const list = draft.value?.shops
  if (!list || i + step < 0 || i + step >= list.length) return
  list.splice(i + step, 0, ...list.splice(i, 1))
}
let timer: number
async function refresh() {
  if (tab.value === 'logs') await loadLogs()
  if (busy.value) return
  try {
    const result = await request<Status>('/api/restock')
    if (busy.value) return
    info.value = result
    if (!draft.value) draft.value = JSON.parse(JSON.stringify(result.settings))
  } catch (e) {
    notify.error((e as Error).message)
  }
}
async function act(path: string, save = false) {
  if (busy.value || !draft.value) return
  const data = JSON.stringify(draft.value)
  if (
    save &&
    draft.value.enabled &&
    !draft.value.dryRun &&
    !(await confirmDialog({
      title: '启用真实下单',
      content: '系统会在缺货时自动创建订单并私聊付款链接。由你手动付款。',
      positiveText: '保存并启用',
    }))
  )
    return
  if (
    path === '/check' &&
    !info.value?.settings.dryRun &&
    !(await confirmDialog({ content: '本次检查可能创建真实订单。确定立即执行？' }))
  )
    return
  if (
    path.endsWith('/close') &&
    !(await confirmDialog({
      title: '确认解除占用',
      content: '请先在店铺核对支付和发货。此操作不会取消店铺订单，系统将停止跟踪原单并允许再次采购。',
      danger: true,
    }))
  )
    return
  busy.value = true
  try {
    info.value = await request<Status>('/api/restock' + path, save ? { method: 'PUT', body: data } : { method: 'POST' })
    if (save) draft.value = JSON.parse(JSON.stringify(info.value.settings))
    notify.success(save ? '策略已保存' : path === '/scan' ? '店铺扫描完成' : path.endsWith('/resume') ? '已恢复自动取货' : '操作完成')
  } catch (e) {
    notify.error((e as Error).message)
  } finally {
    busy.value = false
  }
}
async function force(rule: Rule) {
  if (busy.value || dirty.value) return
  const real = !info.value?.settings.dryRun
  if (
    !(await confirmDialog({
      title: '强制补货',
      content:
        '将忽略「启用补货」开关、检查间隔、缺口判断和未结订单，立即为该分组选品，每次只买 1 个' +
        (real ? '并创建真实订单。原订单继续跟踪，请勿重复付款。预算和最高单价限制仍然生效。' : '。当前为仅模拟，不会真实下单。'),
      positiveText: '强制补货',
      danger: real,
    }))
  )
    return
  busy.value = true
  try {
    info.value = await request<Status>('/api/restock/force', { method: 'POST', body: JSON.stringify({ group: rule.group }) })
    notify.success('强制补货已执行，结果见分组决策和运行日志')
  } catch (e) {
    notify.error((e as Error).message)
  } finally {
    busy.value = false
  }
}
function setTrigger(rule: Rule, mode: string) {
  rule.targetConcurrency = mode === 'capacity' ? 100 : null
  if (mode !== 'capacity') {
    delete rule.windows
    delete rule.boost
  }
}
function setBoost(rule: Rule, on: boolean) {
  rule.boost = on
  rule.maxConcurrency ??= 30
}
function add() {
  const g = groups.value.find((g) => g.enabled && !draft.value?.rules.some((r) => r.group === g.id))
  if (!g) return notify.warning('没有更多可选分组')
  draft.value?.rules.push({
    group: g.id,
    enabled: true,
    targetConcurrency: 100,
    excludeDegraded: true,
    min: 5,
    target: 10,
    limit: 1,
    price: 100,
    plan: 0,
  })
}
onMounted(async () => {
  timer = window.setInterval(refresh, 10000)
  await refresh()
  try {
    const plans = await request<{ id: number; name: string; account: number }[]>('/api/restock/sources')
    sources.value.push(...plans.map((p) => ({ value: p.id, label: '#' + p.id + ' ' + p.name + ' · 账号 ' + p.account })))
  } catch (e) {
    notify.warning((e as Error).message)
  }
  try {
    groups.value = (await api.sub2apiOptions()).groups
  } catch (e) {
    notify.error((e as Error).message)
  }
})
onBeforeUnmount(() => window.clearInterval(timer))
</script>

<template>
  <n-card title="自动补货">
    <template #header-extra
      ><n-tag :type="info?.settings.enabled ? (info.settings.dryRun ? 'info' : 'warning') : 'default'">
        {{ info?.settings.enabled ? (info.settings.dryRun ? '模拟运行' : '自动下单') : '已关闭' }}</n-tag
      ></template
    >
    <n-space v-if="info && draft" vertical :size="16">
      <n-space justify="space-between" align="center">
        <span
          >{{ info.settings.shops.filter((s) => s.enabled).map((s) => s.nickname).join(' > ') }} · Team 5x / 10x · 标题承诺降智质保 ≥
          30 分钟</span
        >
        <span
          >今日预算占用 <b>{{ cash(info.spent) }}</b> / ¥{{ info.settings.budget }}</span
        >
      </n-space>
      <n-tabs v-model:value="tab" type="line">
        <n-tab-pane name="rules" tab="补货策略">
          <n-space vertical :size="16">
            <n-alert v-if="!info.ready" type="info"
              >当前可模拟运行。真实下单前，请在 .env 设置 RESTOCK_CONTACT 和 RESTOCK_FEISHU_*，然后重启服务。</n-alert
            >
            <n-space align="center" :size="22">
              <label><n-switch v-model:value="draft.enabled" /> 启用补货</label>
              <label><n-switch v-model:value="draft.dryRun" /> 仅模拟</label>
              <label :title="info.complaintReady ? '质检失败且复测糖果题仍答错时，带截图提交售后' : '需在 .env 配置 RESTOCK_COMPLAINT_EMAIL 和 RESTOCK_COMPLAINT_PASSWORD'"
                ><n-switch v-model:value="draft.autoComplaint" :disabled="!info.complaintReady" /> 自动售后</label
              >
              <label title="质保期内账号最近 1 小时降智率超过该值时提交售后。0 表示出现一次降智就提交。"
                >售后降智率阈值（%）<n-input-number
                  v-model:value="draft.complaintThreshold"
                  :min="0"
                  :max="99"
                  :disabled="!info.complaintReady || !draft.autoComplaint"
                  style="width: 110px"
              /></label>
              <label
                >检查间隔（秒）<n-input-number v-model:value="draft.interval" :min="30" :max="86400" style="width: 120px"
              /></label>
              <label
                >每日预算（元）<n-input-number v-model:value="draft.budget" :min="0.01" :precision="2" style="width: 140px"
              /></label>
            </n-space>
            <n-card size="small" title="下单店铺（从上到下，优先级递减）">
              <n-space vertical :size="10">
                <n-alert type="info"
                  >上面的店铺有合格商品时，只在它里面选最低价。没有时才看下一个店铺。修改后点击「保存策略」生效。</n-alert
                >
                <n-space v-for="(s, i) in draft.shops" :key="s.token" align="center" :size="12">
                  <n-tag size="small">{{ i + 1 }}</n-tag>
                  <a :href="'https://wzyp.cn/shop/' + encodeURIComponent(s.token)" target="_blank" rel="noreferrer"
                    >{{ s.nickname }}</a
                  >
                  <span class="muted">{{ s.token }}</span>
                  <label><n-switch v-model:value="s.enabled" size="small" /> 启用</label>
                  <n-button size="tiny" :disabled="i === 0" @click="moveShop(i, -1)">上移</n-button>
                  <n-button size="tiny" :disabled="i === draft.shops.length - 1" @click="moveShop(i, 1)">下移</n-button>
                  <n-button size="tiny" text type="error" :disabled="draft.shops.length === 1" @click="draft.shops.splice(i, 1)"
                    >删除</n-button
                  >
                </n-space>
                <n-space align="center">
                  <n-input
                    v-model:value="shopUrl"
                    placeholder="粘贴店铺地址，格式 wzyp.cn/shop/店铺名"
                    style="width: 360px"
                    @keyup.enter="addShop"
                  />
                  <n-button :loading="adding" :disabled="!shopUrl.trim()" @click="addShop">添加店铺</n-button>
                </n-space>
              </n-space>
            </n-card>
            <n-empty v-if="!draft.rules.length" description="添加检查分组，设置目标并发和采购上限" />
            <n-card v-for="(r, i) in draft.rules" :key="i" size="small">
              <n-space vertical :size="12">
                <n-space align="center">
                  <n-switch v-model:value="r.enabled" />
                  <span>检查分组</span>
                  <n-select
                    v-model:value="r.group"
                    style="width: 220px"
                    :options="
                      groups.map((g) => ({
                        label: g.name,
                        value: g.id,
                        disabled: !g.enabled || draft!.rules.some((x) => x !== r && x.group === g.id),
                      }))
                    "
                  />
                  <label
                    ><n-switch
                      :value="r.excludeDegraded !== false"
                      @update:value="r.excludeDegraded = $event"
                    />排除降智</label
                  >
                  <n-button :loading="busy" @click="calculate(r)">试算选品</n-button>
                  <n-button type="warning" :disabled="dirty || busy || info.busy" @click="force(r)">强制补货</n-button>
                  <span v-if="!dirty && info.decisions[r.group]"
                    >{{ r.targetConcurrency != null ? '可用并发' : '可用账号' }}
                    {{ info.decisions[r.group].available ?? '—' }} · {{ info.decisions[r.group].message }}
                    <span class="muted">{{ time(info.decisions[r.group].at) }}</span></span
                  >
                  <n-button text type="error" @click="draft.rules.splice(i, 1)">移除</n-button>
                </n-space>
                <div class="fields">
                  <div>
                    触发条件<n-select
                      :value="r.targetConcurrency != null ? 'capacity' : 'count'"
                      :options="[
                        { label: '按并发', value: 'capacity' },
                        { label: '按账号数', value: 'count' },
                      ]"
                      @update:value="setTrigger(r, $event)"
                    />
                  </div>
                  <div v-if="r.targetConcurrency != null">
                    <span>目标并发</span
                    ><n-input-number
                      :value="r.targetConcurrency"
                      :min="1"
                      :max="10000000"
                      :precision="0"
                      @update:value="r.targetConcurrency = $event ?? 0"
                    />
                  </div>
                  <template v-else>
                    <div>低于（个）<n-input-number v-model:value="r.min" :min="1" :precision="0" /></div>
                    <div>补至（个）<n-input-number v-model:value="r.target" :min="r.min" :precision="0" /></div>
                  </template>
                  <div>单次最多（个）<n-input-number v-model:value="r.limit" :min="1" :max="99" :precision="0" /></div>
                  <div>最高单价（元）<n-input-number v-model:value="r.price" :min="0.01" :precision="2" /></div>
                  <div>新账号质量计划<n-select v-model:value="r.plan" filterable :options="sources" /></div>
                </div>
                <n-space v-if="r.targetConcurrency != null" align="center">
                  <label><n-switch :value="!!r.boost" @update:value="setBoost(r, $event)" /> 提高现有账号并发</label>
                  <template v-if="r.boost">
                    <span>单账号最大并发</span>
                    <n-input-number
                      :value="r.maxConcurrency"
                      :min="1"
                      :max="1000"
                      :precision="0"
                      style="width: 110px"
                      @update:value="r.maxConcurrency = $event ?? 0"
                    />
                    <span class="muted">{{
                      info.perAccount
                        ? '并发不够时先提高，仍不够才买号；富余或关闭后降回导入并发 ' + info.perAccount + '。'
                        : '导入配置未设置并发，开关不生效。'
                    }}</span>
                  </template>
                </n-space>
                <RestockWindows
                  v-if="r.targetConcurrency != null"
                  v-model="r.windows"
                  :current="dirty ? '' : info.schedule[r.group]"
                />
                <div v-if="r.targetConcurrency != null" class="muted">
                  可用账号并发上限之和低于目标时触发。{{
                    info.perAccount ? '每个新账号按 ' + info.perAccount + ' 并发估算。' : '未指定新账号并发，每次先买一个。'
                  }}
                </div>
                <n-alert v-if="preview && preview.key === previewKey(r)" type="info" title="试算结果 · 未下单">
                  {{ r.targetConcurrency != null ? '可用并发' : '可用账号' }} {{ preview.result.available }} /
                  {{ preview.result.target }} · {{ preview.result.message }}
                  <div v-if="preview.result.product">
                    <a :href="'https://wzyp.cn/item/' + preview.result.product.key" target="_blank" rel="noreferrer">{{
                      preview.result.product.title
                    }}</a>
                    · 单价 {{ cash(preview.result.product.price) }} · 库存 {{ preview.result.product.stock }}
                  </div>
                </n-alert>
              </n-space>
            </n-card>
            <span class="muted"
              >每单重扫全店。优先低价，同价优先质保长、库存多的商品。整单金额允许上下浮动
              5%，仍受最高单价和每日预算限制。导入后立即用探针和糖果题检测账号。新账号缺少长期监控计划时，系统复制指定计划。关闭补货后仍跟踪原订单。</span
            >
            <n-space align="center">
              <n-button @click="add">添加分组</n-button>
              <n-button type="primary" :disabled="!dirty" :loading="busy" @click="act('', true)">保存策略</n-button>
              <n-button :disabled="dirty || !info.settings.enabled || info.busy" :loading="busy" @click="act('/check')"
                >立即检查</n-button
              >
              <span v-if="dirty" class="muted">修改尚未保存</span>
            </n-space>
          </n-space>
        </n-tab-pane>
        <n-tab-pane name="products" tab="商品监控">
          <n-space vertical :size="14">
            <n-space align="center"
              ><n-button type="primary" :loading="busy" @click="act('/scan')">扫描店铺</n-button>
              <span
                >候选 {{ items.filter((p) => !p.reason).length }} / {{ items.length }} · {{ time(info.lastScan) }}</span
              ></n-space
            >
            <n-alert type="info"
              >系统只按标题判断质保。选定前请核对商品详情。选定商品先于自动选品，链接一致且标题未变才有效，仍须满足价格上限、库存和预算。</n-alert
            >
            <n-card v-if="draft" size="small" title="人工选定（从上到下，优先级递减）">
              <n-empty v-if="!chosenRows.length" description="没有选定商品，按原规则自动选品" />
              <n-space v-else vertical :size="8">
                <n-space v-for="(k, i) in chosenRows" :key="k.shop + '/' + k.key" align="center" :size="12">
                  <span>#{{ i + 1 }}</span>
                  <n-tag size="small">{{ k.shop }}</n-tag>
                  <a :href="'https://wzyp.cn/item/' + encodeURIComponent(k.key)" target="_blank" rel="noreferrer">{{
                    k.title
                  }}</a>
                  <n-tag :type="k.state.type" size="small">{{ k.state.text }}</n-tag>
                  <n-button size="tiny" :disabled="i === 0" @click="moveChosen(i, -1)">上移</n-button>
                  <n-button size="tiny" :disabled="i === chosenRows.length - 1" @click="moveChosen(i, 1)">下移</n-button>
                  <n-button size="tiny" text type="error" @click="draft.picks.splice(i, 1)">移除</n-button>
                </n-space>
              </n-space>
              <n-space align="center" style="margin-top: 12px">
                <n-button type="primary" :disabled="!dirty" :loading="busy" @click="act('', true)">保存策略</n-button>
                <span v-if="dirty" class="muted">修改尚未保存，保存后生效</span>
              </n-space>
            </n-card>
            <n-data-table :columns="cols" :data="items" :pagination="{ pageSize: 12 }" :scroll-x="880" />
          </n-space>
        </n-tab-pane>
        <n-tab-pane name="orders" tab="采购订单">
          <n-empty v-if="!info.orders.length" description="近 30 天没有订单" />
          <!-- 不用 n-space：它会把动态长度的 v-for 当作固定子节点，订单数变化后会多渲染一张旧卡片。 -->
          <div class="orders">
            <n-card v-for="o in info.orders" :key="o.id" size="small">
              <n-space vertical>
                <n-space justify="space-between"
                  ><strong>{{ o.name }} · {{ o.message }}</strong
                  ><span>{{ time(o.created) }}</span></n-space
                >
                <div>{{ o.title }} × {{ o.quantity }} · {{ o.channel }} · {{ orderPrice(o) }}</div>
                <span class="muted"
                  >{{ o.trade ? '店铺订单号 ' + o.trade : '本地记录 ' + o.id }} · 质保 {{ o.minutes }} 分钟 ·
                  {{ o.notified ? '飞书已通知' : '等待通知或处理' }}</span
                >
                <n-space>
                  <a v-if="o.trade && o.state === 'review'" :href="shopOrderUrl" target="_blank" rel="noreferrer"
                    >店铺查单</a
                  >
                  <n-button v-if="o.url" tag="a" type="primary" :href="o.url" target="_blank" rel="noreferrer"
                    >核对并付款</n-button
                  >
                  <n-button
                    v-if="o.canRecheck || (o.state === 'review' && o.trade && o.message.includes('导入、分组核对'))"
                    type="primary"
                    :disabled="busy || info.busy"
                    @click="act('/orders/' + o.id + '/resume')"
                    >{{ o.canRecheck ? '自动核查' : '重新核对导入并质检' }}</n-button
                  >
                  <n-button
                    v-if="['waiting', 'review'].includes(o.state)"
                    :disabled="busy || info.busy"
                    @click="act('/orders/' + o.id + '/close')"
                    >人工核对后解除占用</n-button
                  >
                </n-space>
              </n-space>
            </n-card>
          </div>
        </n-tab-pane>
        <n-tab-pane name="logs" tab="运行日志">
          <n-space vertical>
            <n-alert type="info">最近 200 条，每 10 秒刷新。服务重启后清空。完整日志在服务的标准输出里。</n-alert>
            <n-data-table :columns="logCols" :data="logs" :pagination="{ pageSize: 20 }" :scroll-x="780" />
          </n-space>
        </n-tab-pane>
      </n-tabs>
    </n-space>
  </n-card>
</template>
<style scoped>
.fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
  gap: 14px;
}
.fields > div {
  display: grid;
  gap: 6px;
}
.orders {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
:deep(a:not(.n-button)) {
  color: inherit;
  text-underline-offset: 3px;
}
</style>
