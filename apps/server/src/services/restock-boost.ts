/**
 * 目标并发不够时提高现有账号的并发，富余时降回导入配置的并发。
 * @author wangzhong
 */
export interface Change {
  id: string
  from: number
  to: number
}
export interface Member {
  id: string
  concurrency: number
}

/** base < 并发 <= max 视为本功能提高过的账号；高于 max 的账号不改。 */
const raised = (c: number, base: number, max: number) => c > base && c <= max

export const resetChanges = (members: Member[], base: number, max: number): Change[] =>
  members.filter((m) => raised(m.concurrency, base, max)).map((m) => ({ id: m.id, from: m.concurrency, to: base }))

/**
 * @param usable 计入可用并发的账号
 * @param raisable 允许提高并发的账号（当前确实可用）
 * @param others 分组内未计入的账号，提高过的直接降回
 * 只调整到刚好达到目标。返回改动和改动后的可用并发。
 */
export function planConcurrency(usable: Member[], raisable: Set<string>, others: Member[], target: number, base: number, max: number) {
  const changes = resetChanges(others, base, max)
  let gap = target - usable.reduce((sum, m) => sum + m.concurrency, 0)
  let available = target - gap
  const order = [...usable].sort((a, b) => b.concurrency - a.concurrency || Number(a.id) - Number(b.id))
  for (const m of order) {
    const step =
      gap > 0 && raisable.has(m.id)
        ? Math.max(0, Math.min(max - m.concurrency, gap))
        : gap < 0 && raised(m.concurrency, base, max)
          ? -Math.min(m.concurrency - base, -gap)
          : 0
    if (!step) continue
    changes.push({ id: m.id, from: m.concurrency, to: m.concurrency + step })
    gap -= step
    available += step
  }
  return { changes, available }
}
