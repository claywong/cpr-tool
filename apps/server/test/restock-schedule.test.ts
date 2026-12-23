import { describe, expect, it } from 'vitest'
import { activeWindow, effectiveRule, validWindows, type TimeWindow } from '../src/services/restock-schedule'

const at = (s: string) => Date.parse(s + ':00+08:00')
const w = (days: TimeWindow['days'], start: string, end: string, target: number): TimeWindow => ({ days, start, end, target })

describe('补货时间段', () => {
  it('重叠时取最小目标，开始包含、结束不包含', () => {
    const list = [w('all', '09:00', '18:00', 100), w('workday', '10:00', '11:00', 50)]
    expect(activeWindow(list, at('2026-12-23T10:00'))?.target).toBe(50)
    expect(activeWindow(list, at('2026-12-23T11:00'))?.target).toBe(100)
    expect(activeWindow(list, at('2026-12-23T18:00'))).toBeUndefined()
  })
  it('区分调休上班日与法定假日', () => {
    const list = [w('workday', '00:00', '24:00', 1), w('holiday', '00:00', '24:00', 2)]
    expect(activeWindow(list, at('2027-01-31T12:00'))?.target).toBe(1) // 周日调休上班
    expect(activeWindow(list, at('2027-02-08T12:00'))?.target).toBe(2) // 周一春节
  })
  it('跨零点按开始那天的日期类型判断', () => {
    const list = [w('workday', '22:00', '02:00', 0)]
    expect(activeWindow(list, at('2026-12-25T23:00'))).toBeDefined() // 周五晚
    expect(activeWindow(list, at('2026-12-26T01:00'))).toBeDefined() // 周六凌晨，属于周五
    expect(activeWindow(list, at('2026-12-27T01:00'))).toBeUndefined() // 周日凌晨，属于周六
  })
  it('套用到规则；按账号数的规则不受影响', () => {
    const windows = [w('all', '00:00', '24:00', 0)]
    expect(effectiveRule({ targetConcurrency: 100, windows }).rule.targetConcurrency).toBe(0)
    expect(effectiveRule({ targetConcurrency: null, windows }).rule.targetConcurrency).toBeNull()
  })
  it('校验格式', () => {
    expect(validWindows([w('all', '23:00', '08:00', 0)])).toBe(true)
    for (const bad of [w('all', '24:00', '08:00', 0), w('all', '9:00', '10:00', 0), w('all', '09:00', '09:00', 0), w('all', '09:00', '10:00', -1)])
      expect(validWindows([bad])).toBe(false)
  })
})
