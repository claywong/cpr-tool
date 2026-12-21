<script setup lang="ts">
import { computed, h, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { RouterLink, RouterView, useRoute } from 'vue-router'
import {
  NButton, NDrawer, NDrawerContent, NIcon, NInput, NLayout, NLayoutContent, NLayoutHeader, NLayoutSider, NMenu, NSpace, NTag, NText,
  type MenuOption,
} from 'naive-ui'
import { MenuOutline, MoonOutline, SunnyOutline } from '@vicons/ionicons5'
import { routes } from '../router'
import { useThemeMode } from '../lib/theme'
import { appState, authed, locked, startHealthPolling, stopHealthPolling, submitToken } from '../stores/appState'
import { autoFollowRunningJob } from '../stores/jobFollower'

const route = useRoute()
const { isDark, toggle } = useThemeMode()
const collapsed = ref(false)
// 窄屏（手机）：侧边栏改为抽屉，内容区占满宽度
const phone = window.matchMedia('(max-width: 767px)')
const narrow = ref(phone.matches)
const drawer = ref(false)
const onPhoneChange = (e: MediaQueryListEvent) => { narrow.value = e.matches; drawer.value = false }
watch(() => route.name, () => { drawer.value = false })
const tokenInput = ref('')

// 菜单由路由 meta 生成：按 group 分组，保持路由声明顺序
const menuOptions = computed<MenuOption[]>(() => {
  const groups = new Map<string, MenuOption[]>()
  for (const r of routes) {
    if (!r.meta) continue
    const item: MenuOption = {
      key: r.name as string,
      label: () => h(RouterLink, { to: { name: r.name as string } }, { default: () => r.meta!.title }),
      icon: () => h(NIcon, null, { default: () => h(r.meta!.icon) }),
    }
    groups.set(r.meta.group, [...(groups.get(r.meta.group) ?? []), item])
  }
  return [...groups].map(([label, children]) => ({ type: 'group', key: label, label, children }))
})

const sub2api = computed(() => appState.health?.sub2api)

onMounted(() => {
  startHealthPolling()
  phone.addEventListener('change', onPhoneChange)
})
onBeforeUnmount(() => {
  stopHealthPolling()
  phone.removeEventListener('change', onPhoneChange)
})
autoFollowRunningJob()
</script>

<template>
  <n-layout :has-sider="!narrow && authed" class="shell">
    <n-drawer v-if="narrow && authed" v-model:show="drawer" placement="left" :width="240">
      <n-drawer-content title="cpr-tool" body-content-style="padding: 0" :native-scrollbar="false">
        <n-menu :value="(route.name as string)" :options="menuOptions" />
      </n-drawer-content>
    </n-drawer>
    <n-layout-sider
      v-else-if="!narrow && authed"
      bordered collapse-mode="width" :collapsed-width="64" :width="208" show-trigger="bar"
      :collapsed="collapsed" :native-scrollbar="false" @update:collapsed="collapsed = $event"
    >
      <div class="brand">{{ collapsed ? 'C' : 'cpr-tool' }}</div>
      <n-menu :value="(route.name as string)" :options="menuOptions" :collapsed="collapsed" :collapsed-width="64" :collapsed-icon-size="20" />
    </n-layout-sider>

    <n-layout>
      <n-layout-header bordered class="header">
        <n-button v-if="narrow && authed" quaternary circle size="small" title="菜单" style="margin-right: 8px" @click="drawer = true">
          <template #icon><n-icon><menu-outline /></n-icon></template>
        </n-button>
        <n-text v-if="authed" strong style="font-size: 16px; white-space: nowrap">{{ route.meta.title }}</n-text>
        <span style="flex: 1" />
        <n-space align="center" :size="narrow ? 6 : 12" :wrap="false">
          <router-link v-if="authed && locked" :to="{ name: 'jobs' }" style="text-decoration: none">
            <n-tag type="info" round size="small">任务 #{{ appState.health?.runningJobId }} 运行中</n-tag>
          </router-link>
          <n-tag v-if="authed && sub2api" :type="sub2api.ok ? 'success' : 'error'" round size="small" :bordered="false">
            {{ narrow ? 'sub2api' : 'sub2api：' }}{{ narrow ? '' : sub2api.ok ? '已连接' : sub2api.message }}
          </n-tag>
          <n-button quaternary circle size="small" :title="isDark ? '切换为浅色' : '切换为深色'" @click="toggle">
            <template #icon><n-icon><component :is="isDark ? SunnyOutline : MoonOutline" /></n-icon></template>
          </n-button>
        </n-space>
      </n-layout-header>

      <n-layout-content class="content" :native-scrollbar="false" :content-style="narrow ? 'padding: 12px' : 'padding: 20px'">
        <div v-if="appState.needToken" class="page" style="max-width: 420px; margin-top: 80px">
          <n-text strong>需要访问令牌</n-text>
          <n-input v-model:value="tokenInput" type="password" show-password-on="click" placeholder="TOOL_TOKEN" @keyup.enter="submitToken(tokenInput)" />
          <n-button type="primary" @click="submitToken(tokenInput)">确定</n-button>
        </div>
        <router-view v-else-if="authed" v-slot="{ Component }">
          <div class="page"><component :is="Component" /></div>
        </router-view>
      </n-layout-content>
    </n-layout>
  </n-layout>
</template>

<style scoped>
.brand { height: 56px; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 18px; letter-spacing: .5px; }
.shell { height: 100vh; height: 100dvh; }
.header { height: 56px; display: flex; align-items: center; padding: 0 20px; }
.content { height: calc(100vh - 57px); height: calc(100dvh - 57px); }
@media (max-width: 767px) {
  .header { padding: 0 12px; }
}
</style>
