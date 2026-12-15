/**
 * 账号的购买信息：套餐类型、购买价格、理论过期时间。三项都可以为空。
 * @author wangzhong
 */
export const PLAN_TYPES = ['team', '5xteam', '10xteam', 'plus', 'pro100', 'pro200', 'pro500'] as const
export type PlanType = (typeof PLAN_TYPES)[number]

export interface PlanMeta {
  planType: PlanType | null
  /** 购买价格，单位为分 */
  priceCents: number | null
  /** 理论过期时间，ISO 8601（UTC），精确到秒 */
  expiresAt: string | null
}

export const EMPTY_PLAN_META: PlanMeta = { planType: null, priceCents: null, expiresAt: null }

const MAX_PRICE_YUAN = 10_000_000

/**
 * 校验并转换请求体里的购买信息。price 的单位是元，最多两位小数。
 * 未传入的字段按空处理。
 */
export function parsePlanMeta(raw: unknown): { ok: true; value: PlanMeta } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: EMPTY_PLAN_META }
  if (typeof raw !== 'object') return { ok: false, error: 'plan 必须是对象' }
  const { planType, price, expiresAt } = raw as Record<string, unknown>

  let plan: PlanType | null = null
  if (planType !== undefined && planType !== null && planType !== '') {
    if (!PLAN_TYPES.includes(planType as PlanType)) return { ok: false, error: `套餐类型必须是 ${PLAN_TYPES.join('、')} 之一` }
    plan = planType as PlanType
  }

  let priceCents: number | null = null
  if (price !== undefined && price !== null && price !== '') {
    if (typeof price !== 'number' || !Number.isFinite(price) || price < 0 || price > MAX_PRICE_YUAN) {
      return { ok: false, error: '购买价格必须是不小于 0 的数字' }
    }
    priceCents = Math.round(price * 100)
    if (Math.abs(priceCents - price * 100) > 1e-6) return { ok: false, error: '购买价格最多两位小数' }
  }

  let expires: string | null = null
  if (expiresAt !== undefined && expiresAt !== null && expiresAt !== '') {
    const t = typeof expiresAt === 'string' ? new Date(expiresAt) : new Date(NaN)
    if (Number.isNaN(t.getTime())) return { ok: false, error: '理论过期时间格式不正确' }
    t.setMilliseconds(0)
    expires = t.toISOString()
  }
  return { ok: true, value: { planType: plan, priceCents, expiresAt: expires } }
}
