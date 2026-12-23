import { expect, it } from 'vitest'
import { planConcurrency } from '../src/services/restock-boost'

const m = (...list: number[]) => list.map((concurrency, i) => ({ id: String(i + 1), concurrency }))
const all = (n: number) => new Set(Array.from({ length: n }, (_, i) => String(i + 1)))

it('只提高到刚好达标', () => {
  const r = planConcurrency(m(25, 25, 25, 25, 25, 25, 25), all(7), [], 200, 25, 30)
  expect(r.available).toBe(200)
  expect(r.changes.map((c) => c.to)).toEqual([30, 30, 30, 30, 30])
})
it('提高到上限仍不够时返回上限合计', () => {
  expect(planConcurrency(m(25, 25), all(2), [], 100, 25, 30).available).toBe(60)
})
it('富余时降回，不低于导入并发；高于最大值和手工调低的账号不改', () => {
  const r = planConcurrency(m(30, 30, 40, 10), all(4), [], 0, 25, 30)
  expect(r.changes).toEqual([
    { id: '1', from: 30, to: 25 },
    { id: '2', from: 30, to: 25 },
  ])
})
it('不可用账号不提高，未计入账号降回', () => {
  const r = planConcurrency(m(25), new Set(), [{ id: '9', concurrency: 30 }], 100, 25, 30)
  expect(r.changes).toEqual([{ id: '9', from: 30, to: 25 }])
  expect(r.available).toBe(25)
})
