import { computed, reactive } from 'vue'
import { ApiError, api, setToken, type Health } from '../api/client'

/**
 * 全站共享状态：sub2api 连接与运行中任务（health）、令牌是否缺失、数据版本号。
 * 页面监听 `appState.version` 刷新自己的数据；任何改动数据的操作调用 `bump()`。
 *
 * @author wangzhong
 */
export const appState = reactive({
  health: null as Health | null,
  needToken: false,
  /** 首次健康检查是否已返回。返回前不显示菜单，避免未授权时菜单闪现。 */
  checked: false,
  version: 0,
})

/** 令牌校验通过后才显示菜单、标题和连接状态。 */
export const authed = computed(() => appState.checked && !appState.needToken)

/** 有任务运行时，所有会改动账号的操作都禁用。 */
export const locked = computed(() => appState.health?.runningJobId != null)

export function bump(): void {
  appState.version += 1
}

export async function refreshHealth(): Promise<void> {
  try {
    appState.health = await api.health()
    appState.needToken = false
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) appState.needToken = true
  } finally {
    appState.checked = true
  }
}

export function submitToken(token: string): void {
  setToken(token)
  void refreshHealth().then(bump)
}

let timer = 0

export function startHealthPolling(intervalMs = 5000): void {
  stopHealthPolling()
  void refreshHealth()
  timer = window.setInterval(refreshHealth, intervalMs)
}

export function stopHealthPolling(): void {
  window.clearInterval(timer)
}
