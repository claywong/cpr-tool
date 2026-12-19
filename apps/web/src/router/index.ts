import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router'
import type { Component } from 'vue'
import {
  CartOutline, PeopleOutline, PlayCircleOutline, PulseOutline, ServerOutline, ShieldCheckmarkOutline, SettingsOutline,
} from '@vicons/ionicons5'

/**
 * 路由表同时驱动侧边菜单：meta.group 决定菜单分组，meta.title / icon 决定菜单项外观。
 * 新增功能：加一个页面文件，再在这里加一条路由。
 *
 * @author wangzhong
 */
declare module 'vue-router' {
  interface RouteMeta {
    title: string
    group: string
    icon: Component
  }
}

export const routes: RouteRecordRaw[] = [
  { path: '/', redirect: '/accounts' },
  {
    path: '/accounts', name: 'accounts', component: () => import('../pages/AccountsPage.vue'),
    meta: { title: '本地账号', group: '账号', icon: PeopleOutline },
  },
  {
    path: '/sub2api', name: 'sub2api', component: () => import('../pages/Sub2apiAccountsPage.vue'),
    meta: { title: 'sub2api 账号', group: '账号', icon: ServerOutline },
  },
  {
    path: '/jobs', name: 'jobs', component: () => import('../pages/JobsPage.vue'),
    meta: { title: '运行任务', group: '运行', icon: PlayCircleOutline },
  },
  {
    path: '/guard', name: 'guard', component: () => import('../pages/GuardPage.vue'),
    meta: { title: '守护', group: '运行', icon: ShieldCheckmarkOutline },
  },
  {
    path: '/restock', name: 'restock', component: () => import('../pages/RestockPage.vue'),
    meta: { title: '自动补货', group: '运行', icon: CartOutline },
  },
  {
    path: '/board', name: 'board', component: () => import('../pages/BoardPage.vue'),
    meta: { title: '运维看板', group: '监控', icon: PulseOutline },
  },
  {
    path: '/settings', name: 'settings', component: () => import('../pages/SettingsPage.vue'),
    meta: { title: '导入配置', group: '配置', icon: SettingsOutline },
  },
  { path: '/:pathMatch(.*)*', redirect: '/accounts' },
]

export const router = createRouter({ history: createWebHistory(), routes })

router.afterEach((to) => {
  document.title = to.meta.title ? `${to.meta.title} · cpr-tool` : 'cpr-tool'
})

