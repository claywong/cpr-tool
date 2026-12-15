import type { Sub2apiClient } from '../clients/sub2api-client'
import type { Repository } from '../db/repository'

/**
 * 删除本地账号，可同步删除 sub2api 中同邮箱的账号（含各个工作空间的条目）。
 * 先删 sub2api 再删本地：sub2api 删除失败时本地保持原样，可重试。
 * @author wangzhong
 */
export interface RemovalResult {
  /** 实际删除的本地账号数 */
  removed: number
  /** 实际删除的 sub2api 账号数 */
  sub2apiRemoved: number
}

const DELETE_CHUNK = 200 // 每次最多删除 200 个

export async function removeAccounts(
  repo: Repository,
  sub2api: Sub2apiClient,
  ids: number[],
  deleteRemote: boolean,
): Promise<RemovalResult> {
  const views = ids.flatMap((id) => repo.getView(id) ?? [])
  let sub2apiRemoved = 0
  if (deleteRemote && views.length > 0) {
    const emails = new Set(views.map((v) => v.email.toLowerCase()))
    const targets = (await sub2api.listAllAccounts()).filter((a) => a.email && emails.has(a.email.toLowerCase()))
    for (let i = 0; i < targets.length; i += DELETE_CHUNK) {
      const chunk = targets.slice(i, i + DELETE_CHUNK)
      await sub2api.deleteAccounts(chunk.map((t) => t.id))
      sub2apiRemoved += chunk.length
    }
  }
  const removed = repo.deleteMany(views.map((v) => v.id))
  return { removed, sub2apiRemoved }
}
