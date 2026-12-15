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
  /** 理论过期时间，ISO 8601（UTC），精确到小时 */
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
    t.setMinutes(0, 0, 0) // 只精确到小时
    expires = t.toISOString()
  }
  return { ok: true, value: { planType: plan, priceCents, expiresAt: expires } }
}

/** 部分更新：键存在表示修改，值为 null 表示清空；键不存在表示保持不变。 */
export type PlanPatch = Partial<PlanMeta>

const PATCH_KEYS = [
  ['planType', 'planType'],
  ['price', 'priceCents'],
  ['expiresAt', 'expiresAt'],
] as const

export function parsePlanPatch(raw: unknown): { ok: true; value: PlanPatch } | { ok: false; error: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'plan 必须是对象' }
  const input = raw as Record<string, unknown>
  const value: Record<string, unknown> = {}
  for (const [inKey, outKey] of PATCH_KEYS) {
    if (!(inKey in input)) continue
    if (input[inKey] === null) {
      value[outKey] = null
      continue
    }
    const one = parsePlanMeta({ [inKey]: input[inKey] })
    if (!one.ok) return one
    value[outKey] = one.value[outKey]
  }
  if (Object.keys(value).length === 0) return { ok: false, error: 'plan 至少要包含 planType、price、expiresAt 之一' }
  return { ok: true, value: value as PlanPatch }
}
