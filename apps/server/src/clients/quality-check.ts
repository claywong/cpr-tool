/**
 * 采购账号的即时检测：题目、模型与结果判定。
 *
 * @author wangzhong
 */

/** pass：探针满血且糖果题答对；fail：探针降智或答错；unknown：本次无法判断，可重试。 */
export type QualityVerdict = 'pass' | 'fail' | 'unknown'

export const CANDY_MODEL = 'gpt-6.3-astra'

// 题目与 sub2api 页面的「糖果逻辑测试」一致，标准答案 21。
export const CANDY_PROMPT = `在一个黑色的袋子里放有三种口味的糖果，每种糖果有两种不同的形状（圆形和五角星形，不同的形状靠手感可以分辨）。现已知不同口味的糖和不同形状的数量统计如下表。参赛者需要在活动前决定摸出的糖果数目，那么，最少取出多少个糖果才能保证手中同时拥有不同形状的苹果味和桃子味的糖？（同时手中有圆形苹果味匹配五角星桃子味糖果，或者有圆形桃子味匹配五角星苹果味糖果都满足要求）
苹果味 桃子味 西瓜味
圆形 7 9 8
五角星形 7 6 4

只输出最终整数，不要解释。`

export interface CandyResult {
  verdict: QualityVerdict
  /** 模型的原始回答。 */
  answer: string
}

/** 解析题目测试的 SSE 响应。流未成功结束或回答里没有数字时无法判断。 */
export function parseCandy(sse: string): CandyResult {
  let answer = ''
  let success = false
  for (const line of sse.split('\n')) {
    if (!line.startsWith('data:')) continue
    try {
      const event = JSON.parse(line.slice(5)) as { type?: string; text?: string; success?: boolean }
      if (event.type === 'content') answer += event.text ?? ''
      if (event.type === 'test_complete') success = event.success === true
    } catch {
      return { verdict: 'unknown', answer }
    }
  }
  const numbers = answer.match(/\d+/g)
  if (!success || !numbers) return { verdict: 'unknown', answer }
  return { verdict: numbers.every((n) => n === '21') ? 'pass' : 'fail', answer }
}

export const judgeCandy = (sse: string): QualityVerdict => parseCandy(sse).verdict
