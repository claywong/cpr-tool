import { reactive } from 'vue'
import { api, type ImportSettings } from '../api/client'
import { confirmDialog } from '../lib/feedback'

/**
 * 导入配置的前端共享状态：已保存的版本，以及编辑中的版本是否有未保存修改。
 * 运行按钮用它提醒用户「运行用的是已保存的配置，不是屏幕上改到一半的内容」。
 */
export const importSettingsState = reactive({
  saved: null as ImportSettings | null,
  dirty: false,
})

const MODE_LABEL: Record<ImportSettings['proxyMode'], string> = {
  none: '不指定', fixed: '固定一个', rotate: '轮换', least_used: '最少使用', request: '按请求分散',
}

export function describeSettings(s: ImportSettings | null): string {
  if (!s) return '未加载'
  const group = s.groupIds.length ? `分组 ${s.groupIds.length} 个` : '不分组'
  const picked = s.proxyMode !== 'none' && s.proxyIds.length ? `（${s.proxyIds.length} 个）` : ''
  const login = s.authProvider === 'session' ? 'Session Studio' : '转换站'
  return `${group} · 登录：${login} · 代理：${MODE_LABEL[s.proxyMode]}${picked}`
}

/** 从服务端读取已保存的配置，供不打开「导入配置」页的地方使用。 */
export async function loadSavedSettings(): Promise<void> {
  importSettingsState.saved = await api.getSettings().catch(() => importSettingsState.saved)
}

/** 运行前调用。有未保存修改时让用户确认；返回 false 表示取消运行。 */
export async function confirmRunSettings(): Promise<boolean> {
  if (!importSettingsState.dirty) return true
  return confirmDialog({
    title: '导入配置有未保存的修改',
    content: `本次运行仍使用已保存的配置：${describeSettings(importSettingsState.saved)}。继续运行吗？（取消后可先保存配置）`,
    positiveText: '继续运行',
  })
}

/** sub2api 账号 status=error 时的 errorReason 中文说明（由 error_message 归类）。 */
export const ERROR_REASON_LABEL: Record<string, string> = {
  access_token_expired: '访问令牌过期',
  credential_expired: '凭据（RT）过期',
  credential_invalid: '凭据无效（401）',
  account_banned: '账号被封',
  account_unverified: '账号未验证',
  other: '其他错误',
}
export const reasonLabel = (r: string | null): string => (r ? ERROR_REASON_LABEL[r] ?? r : '')
