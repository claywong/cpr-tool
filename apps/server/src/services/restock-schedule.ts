/**
 * 按时间段调整目标并发。时间一律按北京时间，工作日包括调休上班日。
 * @author wangzhong
 */
import chineseDays from 'chinese-days'

export interface TimeWindow {
  days: 'all' | 'workday' | 'holiday'
  /** HH:MM */
  start: string
  /** HH:MM 或 24:00。小于 start 表示跨零点，按开始那天的日期类型判断。 */
  end: string
  /** 目标并发，0 表示不下单。 */
  target: number
}

const START = /^([01]\d|2[0-3]):[0-5]\d$/
const DAYS = ['all', 'workday', 'holiday']
const BEIJING = 8 * 3600_000
const DAY = 24 * 3600_000

export function validWindows(windows: unknown) {
  return (
    Array.isArray(windows) &&
    windows.length <= 20 &&
    windows.every(
      (w: TimeWindow) =>
        !!w &&
        DAYS.includes(w.days) &&
        START.test(w.start) &&
        (START.test(w.end) || w.end === '24:00') &&
        w.start !== w.end &&
        Number.isSafeInteger(w.target) &&
        w.target >= 0 &&
        w.target <= 10000000,
    )
  )
}

const DAY_NAMES = { all: '全部', workday: '工作日', holiday: '假日' }

/** 返回当前命中的时间段中目标并发最小的一个；没有命中时返回 undefined。 */
export function activeWindow(windows: TimeWindow[] | undefined, now = Date.now()) {
  if (!windows?.length) return undefined
  const local = new Date(now + BEIJING).toISOString()
  const time = local.slice(11, 16)
  const dayType = (date: string) => (chineseDays.isWorkday(date) ? 'workday' : 'holiday')
  const today = dayType(local.slice(0, 10))
  const yesterday = dayType(new Date(now + BEIJING - DAY).toISOString().slice(0, 10))
  const on = (w: TimeWindow, day: string) => w.days === 'all' || w.days === day
  let best: TimeWindow | undefined
  for (const w of windows) {
    const hit =
      w.start < w.end
        ? on(w, today) && time >= w.start && time < w.end
        : (on(w, today) && time >= w.start) || (on(w, yesterday) && time < w.end)
    if (hit && (!best || w.target < best.target)) best = w
  }
  return best
}

export const windowLabel = (w: TimeWindow) => DAY_NAMES[w.days] + ' ' + w.start + '–' + w.end + ' 目标 ' + w.target

/** 套用时间段后的规则。note 供决策文字使用，未命中时为空串。 */
export function effectiveRule<T extends { targetConcurrency?: number | null; windows?: TimeWindow[] }>(rule: T, now = Date.now()) {
  const w = rule.targetConcurrency == null ? undefined : activeWindow(rule.windows, now)
  if (!w) return { rule, note: '' }
  return { rule: { ...rule, targetConcurrency: w.target }, note: ' · 时间段 ' + windowLabel(w) }
}
