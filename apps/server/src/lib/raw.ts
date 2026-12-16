/**
 * 读取 sub2api 原始 JSON 的小工具：字段缺失或类型不对时给出安全的默认值。
 * @author wangzhong
 */
export type Raw = Record<string, unknown>

export const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
export const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
export const boolOrNull = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null)
export const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v))
export const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
export const obj = (v: unknown): Raw => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {})

/** 接口有的返回数组，有的返回以 ID 为 key 的对象；统一成数组。 */
export const list = (v: unknown): Raw[] =>
  (Array.isArray(v) ? v : Object.values(obj(v))).filter((x): x is Raw => !!x && typeof x === 'object')
