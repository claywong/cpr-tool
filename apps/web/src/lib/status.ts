import type { AccountStatus } from '../api/client'

/** 本地账号状态的中文名与标签颜色。 */
export const ACCOUNT_STATUS_LABEL: Record<AccountStatus, string> = {
  pending: '待授权', authorizing: '授权中', authorized: '已授权', importing: '导入中', imported: '已导入',
  auth_failed: '授权失败', import_failed: '导入失败', import_unknown: '导入结果未知',
  free_only: '仅 free，未导入',
}

export type TagType = 'default' | 'success' | 'warning' | 'error' | 'info'

export const ACCOUNT_STATUS_TAG: Record<AccountStatus, TagType> = {
  pending: 'default', authorizing: 'info', authorized: 'info', importing: 'info', imported: 'success',
  auth_failed: 'error', import_failed: 'error', import_unknown: 'warning', free_only: 'warning',
}
