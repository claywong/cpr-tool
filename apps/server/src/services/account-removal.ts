import type { CprClient } from '../clients/cpr-client'
import type { Repository } from '../db/repository'

/**
 * 删除本地账号，可同步删除 cpr 中同邮箱的账号（含各个工作空间的条目）。
 * 先删 cpr 再删本地：cpr 删除失败时本地保持原样，可重试。
 * @author wangzhong
 */
export interface RemovalResult {
  /** 实际删除的本地账号数 */
  removed: number
  /** 实际删除的 cpr 账号数 */
  cprRemoved: number
}

const CPR_DELETE_CHUNK = 200 // cpr 一次最多删除 200 个

export async function removeAccounts(
  repo: Repository,
  cpr: CprClient,
  ids: number[],
  deleteCpr: boolean,
): Promise<RemovalResult> {
  const views = ids.flatMap((id) => repo.getView(id) ?? [])
  let cprRemoved = 0
  if (deleteCpr && views.length > 0) {
    const emails = new Set(views.map((v) => v.email.toLowerCase()))
    const targets = (await cpr.listAllAccounts()).filter((a) => a.email && emails.has(a.email.toLowerCase()))
    for (let i = 0; i < targets.length; i += CPR_DELETE_CHUNK) {
      const chunk = targets.slice(i, i + CPR_DELETE_CHUNK)
      await cpr.deleteAccounts(chunk.map((t) => t.id))
      cprRemoved += chunk.length
    }
  }
  const removed = repo.deleteMany(views.map((v) => v.id))
  return { removed, cprRemoved }
}
