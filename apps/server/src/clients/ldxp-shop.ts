import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { errText, noopLog, type Log } from '../lib/log'

const origin = 'https://wzyp.cn'
const shopUrl = (token: string) => origin + '/shop/' + token

/** 只接受 https://wzyp.cn/shop/<店铺>，避免请求任意地址。 */
export function parseShopUrl(raw: string): string {
  let url: URL
  try {
    const text = String(raw).trim()
    url = new URL(/^[a-z]+:\/\//i.test(text) ? text : 'https://' + text)
  } catch {
    throw Error('店铺地址格式错误')
  }
  const token = /^\/shop\/([\w-]{3,80})\/?$/.exec(url.pathname)?.[1]
  if (url.origin !== origin || url.username || url.password || !token) throw Error('只支持 https://wzyp.cn/shop/<店铺> 格式的地址')
  return token
}

/** 下单店铺，数组顺序即优先级。nickname 用于核对商品确实属于该店铺。 */
export interface ShopInfo {
  token: string
  nickname: string
}
export const defaultShops: ShopInfo[] = [
  { token: 'GGBoy', nickname: 'GGBoy' },
  { token: 'TomAI', nickname: 'TomAI🔥' },
]

export interface Product {
  shop: string // 店铺 token
  nickname: string // 店铺昵称，下单前用来核对商品属于该店铺
  priority: number // 店铺优先级，越小越优先
  page?: number
  key: string
  title: string
  price: number // 分
  stock: number
  min: number
  minutes: number
  reason: string
}

export interface Checkout {
  channel: number
  channelName: string
  juuid: string
  password: string
}

const duration = '(半个?小时|一小时|两小时|\\d+(?:\\.\\d+)?(?:小时|h|分钟|min|分))'
const quality = '(?:不?降智|智商)'
const guarantee = '(?:质保|包|保)'
const since = '(?:购买后?|下单后?|下单开始|付款后?)?'
// 部分店铺把「降智」写成「降至」，只在紧跟质保时长时认；后面接数字的是额度描述。
const typo = '降至(?![\\d一二两三四五六七八九零])'
const period = new RegExp(
  [
    guarantee + since + duration + '内?(?:' + quality + '|' + typo + ')',
    guarantee + quality + duration,
    quality + '质保' + duration,
    duration + '质保' + quality,
  ].join('|'),
  'gi',
)

export function warrantyMinutes(title: string): number {
  const s = title.normalize('NFKC').toLowerCase().replace(/\s/g, '')
  if (!s.includes('team') || !/(?:^|[^\d.])(?:5|10)[x倍]|teamx(?:5|10)(?!\d)/.test(s)) return 0
  if (
    /不(?:提供|支持)?(?:包|保|质保|售后).{0,12}(?:降智|智商)|默认降智|(?:降智|智商).{0,6}(?:不包|不保|不质保|不售后)|无任何质保/.test(
      s,
    )
  )
    return 0
  const values = Array.from(s.matchAll(period), (m) => {
    const t = m.slice(1).find(Boolean)!
    if (t.startsWith('半')) return 30
    if (t === '一小时') return 60
    if (t === '两小时') return 120
    return Math.floor(parseFloat(t) * (/小时|h/.test(t) ? 60 : 1))
  })
  return values.length ? Math.min(...values) : 0
}

function cents(raw: unknown) {
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(String(raw))) return 0
  return Math.round(Number(raw) * 100)
}
type Row = Record<string, any>
function product(r: Row, shop = defaultShops[0].token, priority = 0, nickname = defaultShops[0].nickname): Product {
  const title = String(r.name ?? r.title ?? '')
  const key = String(r.goods_key ?? '')
  const minutes = warrantyMinutes(title)
  const price = cents(r.real_price ?? r.price)
  const stock = Number(r.stock ?? r.stock_count ?? r.extend?.stock_count ?? -1)
  const min = Number(r.extend?.limit_count || 1)
  const reason =
    !/^[\w-]{3,80}$/.test(key) || !price || !Number.isInteger(min) || min < 1
      ? '商品数据不完整'
      : r.status != null && Number(r.status) !== 1
        ? '下架'
        : !minutes
          ? '套餐或降智质保不匹配'
          : minutes < 30
            ? '质保不足30分钟'
            : !Number.isSafeInteger(stock) || stock < min
              ? '库存未知或不足'
              : ''
  return { shop, nickname, priority, key, title, minutes, price, stock, min, reason }
}

export function paymentUrl(raw: string) {
  const u = new URL(raw)
  if (!['https://wzyp.cn', 'https://pay.ldxp.cn'].includes(u.origin) || u.username || u.password) throw Error('付款链接异常')
  return u.href
}

// 只保留固定分类和数值状态码，不复制上游返回的联系方式、查询密码或支付链接。
export class CheckoutError extends Error {
  constructor(
    message: string,
    readonly trade = '',
  ) {
    super(message)
  }
}

function rejection(data: Row) {
  const text = String(data.msg ?? data.message ?? '')
  const reason = /保护您的卡密安全/.test(text)
    ? '需要会话验证'
    : /查询密码|安全密码/.test(text)
      ? '查询密码不符合要求'
      : /联系方式|手机号|邮箱/.test(text)
        ? '联系方式不符合要求'
        : /验证码|人机验证/.test(text)
          ? '店铺要求人工验证'
          : /库存|缺货|售罄/.test(text)
            ? '库存不足'
            : /支付渠道|支付方式/.test(text)
              ? '支付渠道不可用'
              : '店铺返回错误'
  const code = /^-?\d{1,8}$/.test(String(data.code)) ? '（代码 ' + data.code + '）' : ''
  return new CheckoutError(reason + code)
}

function validateContact(value: string, format: string) {
  const checks: Record<string, RegExp> = {
    any: /^.{6,64}$/u,
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    mobile: /^1\d{10}$/,
    qq: /^\d{5,12}$/,
    wechat: /^[a-zA-Z][-_a-zA-Z0-9]{5,19}$/,
  }
  if (!Object.hasOwn(checks, format) || !checks[format].test(value)) throw Error('联系方式不符合商品要求')
}

export type Solver = (image: Buffer) => Promise<string>

// 类型声明只收路径，运行时同样接受 Buffer。
type Ocr = { classification(image: string | Buffer): Promise<unknown> }
let ocr: Promise<Ocr> | undefined
/** 本地 OCR 识别 4 位验证码。首次调用才加载模型，加载失败不影响其他功能。 */
export const recognize: Solver = async (image) => {
  ocr ??= import('ddddocr-node').then(({ DdddOcr }) => new DdddOcr() as unknown as Ocr)
  return String(await (await ocr).classification(image)).replace(/\s/g, '')
}

/** ESA 计算题：sha256(prefix + n) 前 POW_HEX 个 hex 位为 0。 */
function powSolve(prefix: string, limit = 5_000_000): string {
  const zeros = '000'
  for (let n = 0; n < limit; n++) {
    if (createHash('sha256').update(prefix + n).digest('hex').startsWith(zeros)) return String(n)
  }
  return ''
}

/** captchaStart 用：X-Ld-Pow0 = timestamp.random16hex.answer */
function computePow0(): string {
  const ts = String(Math.floor(Date.now() / 1000))
  const r = randomBytes(8).toString('hex')
  const n = powSolve(`ldpow0:${ts}:${r}:`)
  return n ? `${ts}.${r}.${n}` : 'fail'
}

/** captchaCheck 用：X-Ld-Pow = answer（仅数字） */
function computePow(key: string): string {
  if (!/^[0-9a-zA-Z]{1,64}$/.test(key)) return 'fail'
  return powSolve(`ldpow1:${key}:`) || 'fail'
}

/** 2Captcha 对阿里云验证码返回对象，请求头必须是 JSON 字符串；直接 String() 会变成 [object Object]。 */
export function captchaVerifyParam(result: unknown): string {
  const text = typeof result === 'string' ? result : result && typeof result === 'object' ? JSON.stringify(result) : ''
  if (!text) throw new Error('2Captcha result: 凭证为空')
  return text
}

/** 调用 2Captcha 解决阿里云验证码，返回 captcha-verify-param 值。 */
async function solveAliyunCaptcha(apiKey: string, log: Log): Promise<string> {
  const params = new URLSearchParams({
    key: apiKey,
    method: 'alibaba',
    pageurl: origin + '/order',
    scene_id: 'n2c27ds0',
    prefix: 'esa-sis5p4b9qz',
    region: 'cn',
    api_get_lib: 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js',
    json: '1',
  })
  const submitRes = await fetch('https://2captcha.com/in.php', {
    method: 'POST',
    body: params,
    signal: AbortSignal.timeout(15000),
  })
  const submitData = (await submitRes.json()) as Record<string, any>
  if (submitData.status !== 1) throw new Error('2Captcha submit: ' + String(submitData.request ?? submitData.error_text ?? 'unknown'))
  const taskId = String(submitData.request)
  log.info({ taskId }, '2Captcha 任务已提交')

  for (let i = 0; i < 24; i++) {
    await delay(5000)
    const r = await fetch(`https://2captcha.com/res.php?key=${encodeURIComponent(apiKey)}&action=get&id=${encodeURIComponent(taskId)}&json=1`, {
      signal: AbortSignal.timeout(15000),
    })
    const d = (await r.json()) as Record<string, any>
    if (d.status === 1) {
      log.info({}, '2Captcha 解题成功')
      return captchaVerifyParam(d.request)
    }
    if (d.request !== 'CAPCHA_NOT_READY') throw new Error('2Captcha result: ' + String(d.request))
  }
  throw new Error('2Captcha: 超时')
}

/** 店铺返回 403 后，暂停建立会话的时间。 */
const sessionBlocked = 600000
const sessionCooldown = 300000 // 识别失败后冷却，避免触发店铺风控
const orderPage = origin + '/order'

/** 需要跨重启保留的会话状态。cookies 是店铺会话凭据，存储时必须加密。 */
export interface SessionState {
  visitorId: string
  cookies: [string, string][]
  verifiedAt: number
  retryAt: number
}
export interface SessionStore {
  load(): SessionState | null
  save(state: SessionState): void
}

export interface Complaint {
  content: string
  email: string
  /** 投诉查询密码，6 位数字。 */
  password: string
  /** PNG 截图，最多 3 张。 */
  images: Buffer[]
}
export type ComplaintResult = 'submitted' | 'exists' | 'expired'

/** 手工拼 multipart：经代理时用的 undici fetch 不识别全局 FormData。 */
function multipart(image: Buffer) {
  const boundary = 'cpr' + randomBytes(12).toString('hex')
  const head = '--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="test.png"\r\nContent-Type: image/png\r\n\r\n'
  return {
    type: 'multipart/form-data; boundary=' + boundary,
    body: Buffer.concat([Buffer.from(head), image, Buffer.from('\r\n--' + boundary + '--\r\n')]),
  }
}

/** 售后接口的失败原因要能看懂，保留店铺提示，但去掉链接、邮箱和长数字。 */
function complaintError(data: Row | null) {
  const text = String(data?.msg ?? '').replace(/https?:\/\/\S+|\S+@\S+|\d{5,}/g, '*').slice(0, 60)
  return new CheckoutError(text || '店铺响应格式异常')
}

/** 403 正文摘要：去掉脚本、标签、链接、邮箱、IP、长数字和长令牌，只留能区分拦截原因的文字。 */
export function blockedSummary(body: string) {
  return body
    .slice(0, 200000)
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->|<[^>]*>/g, ' ')
    .replace(/https?:\/\/\S+|[^\s"']+@[^\s"']+|\d{1,3}(?:\.\d{1,3}){3}|\d{5,}|[\w+/=-]{24,}/g, '*')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
}

/** 只描述打码凭证的格式（长度、编码、字段名），不输出凭证内容。 */
export function captchaShape(param: string | undefined) {
  if (!param) return null
  const parse = (text: string) => {
    try {
      const v = JSON.parse(text)
      return v && typeof v === 'object' ? Object.keys(v).slice(0, 20) : null
    } catch {
      return null
    }
  }
  const plain = parse(param)
  const keys = plain ?? parse(Buffer.from(param, 'base64').toString('utf8'))
  return { length: param.length, format: plain ? 'json' : keys ? 'base64-json' : 'unknown', keys }
}

export class Shop {
  private visitorId = randomBytes(8).toString('hex')
  private readonly cookies = new Map<string, string>()
  private next = 0
  private verifiedAt = 0
  private retryAt = 0
  /** 最近 1 小时的请求记录，只用于 403 诊断。 */
  private sent: { at: number; captcha: boolean }[] = []
  constructor(
    private readonly http: typeof fetch = fetch,
    private readonly pace = 1000,
    private readonly queryPassword?: string,
    private readonly contact = '',
    private readonly solve: Solver = recognize,
    private readonly shops: ShopInfo[] = defaultShops,
    private readonly log: Log = noopLog,
    private readonly store?: SessionStore,
    private readonly captchaKey?: string,
  ) {
    this.restore()
  }

  private restore() {
    try {
      const s = this.store?.load()
      if (!s || !/^[0-9a-f]{16}$/.test(s.visitorId) || !Array.isArray(s.cookies)) return
      this.visitorId = s.visitorId
      for (const [k, v] of s.cookies) if (typeof k === 'string' && typeof v === 'string') this.cookies.set(k, v)
      this.verifiedAt = Number(s.verifiedAt) || 0
      this.retryAt = Number(s.retryAt) || 0
      this.log.info({ verified: this.verifiedAt > 0, blockedSeconds: Math.max(0, Math.round((this.retryAt - Date.now()) / 1000)) }, '已恢复店铺会话')
    } catch (e) {
      this.log.warn({ error: errText(e) }, '读取店铺会话失败，已忽略')
    }
  }

  private persist() {
    try {
      this.store?.save({ visitorId: this.visitorId, cookies: [...this.cookies], verifiedAt: this.verifiedAt, retryAt: this.retryAt })
    } catch (e) {
      this.log.warn({ error: errText(e) }, '保存店铺会话失败')
    }
  }

  /** 403 时记录请求量、验证码次数和限流响应头和脱敏后的正文摘要，用于确认店铺的拦截原因。 */
  private async traffic(path: string, r: Response, captchaParam?: string) {
    const body = await r.text().catch(() => '')
    const now = Date.now()
    const within = (ms: number) => this.sent.filter((x) => now - x.at < ms)
    const headers: Record<string, string> = {}
    r.headers?.forEach?.((v, k) => {
      if (/^(retry-after|ratelimit|x-ratelimit|server|via|cf-ray|x-waf|x-tengine|x-ca-|x-esa|x-captcha-|content-type)/i.test(k)) headers[k] = v.slice(0, 100)
    })
    return {
      path,
      requests5m: within(300000).length,
      requests10m: within(600000).length,
      requests1h: this.sent.length,
      captchaStarts10m: within(600000).filter((x) => x.captcha).length,
      captchaStarts1h: this.sent.filter((x) => x.captcha).length,
      sessionAgeSeconds: this.verifiedAt ? Math.round((now - this.verifiedAt) / 1000) : null,
      headers,
      headerNames: [...(r.headers?.keys?.() ?? [])],
      bodyLength: body.length,
      body: blockedSummary(body),
      captchaParam: captchaShape(captchaParam),
    }
  }

  private async send(href: string, body: Row | undefined, ref: string, file?: ReturnType<typeof multipart>, extraHeaders?: Record<string, string>) {
    const url = new URL(href, origin)
    if (url.origin !== origin || !url.pathname.startsWith('/shopApi/')) throw Error('店铺地址异常')
    const at = Math.max(this.next, Date.now())
    this.next = at + this.pace
    if (at > Date.now()) await delay(at - Date.now())
    const cookie = [...this.cookies].map(([k, v]) => k + '=' + v).join('; ')
    const sentAt = Date.now()
    this.sent = this.sent.filter((x) => sentAt - x.at < 3600000)
    this.sent.push({ at: sentAt, captcha: /\/captchastart$/i.test(url.pathname) })
    const r = await this.http(url.href, {
      method: body || file ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        Visitorid: this.visitorId,
        Origin: origin,
        Referer: ref,
        'Content-Type': file?.type ?? 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
        ...extraHeaders,
      },
      body: file ? new Uint8Array(file.body) : body ? JSON.stringify(body) : undefined,
    })
    for (const line of r.headers?.getSetCookie?.() ?? []) {
      const [pair] = line.split(';')
      const i = pair.indexOf('=')
      if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1))
    }
    if (r.status === 403) {
      this.log.warn(await this.traffic(url.pathname, r, extraHeaders?.['captcha-verify-param']), '店铺返回 403，限流诊断')
      throw new CheckoutError('店铺要求人工验证（HTTP 403）')
    }
    if (!r.ok) throw new CheckoutError('店铺请求失败（HTTP ' + r.status + '）')
    return r
  }

  private async request(path: string, body: Row | undefined, ref: string, extraHeaders?: Record<string, string>) {
    const r = await this.send(path, body, ref, undefined, extraHeaders)
    if (!body) return r.text()
    const data = (await r.json().catch(() => null)) as Row | null
    if (!data || typeof data !== 'object') throw new CheckoutError('店铺响应格式异常')
    if (data.code !== 1 || !data.data) throw rejection(data)
    return data.data
  }

  /**
   * 取卡密前必须先过验证码并按联系方式查询订单，店铺才在该会话内放行 Order/info。
   * 不按时钟提前续期：会话建立后一直复用，店铺返回「需要会话验证」时才由 delivery 重建。
   */
  private async session() {
    if (!this.contact || this.verifiedAt) return
    if (Date.now() < this.retryAt) throw new CheckoutError('店铺会话验证冷却中，稍后重试')
    this.log.info({}, '开始建立店铺查询会话（验证码 + 联系方式查询）')
    try {
      await this.verify()
    } catch (e) {
      // 店铺返回 403 时暂停建立会话，避免继续请求验证码接口加重限流。
      if (String((e as Error)?.message).includes('人工验证')) {
        this.retryAt = Date.now() + sessionBlocked
        this.persist()
        this.log.warn({ cooldownSeconds: sessionBlocked / 1000 }, '店铺拒绝验证码接口（HTTP 403），暂停建立会话')
      }
      throw e
    }
  }

  private async verify() {
    for (let i = 0; i < 3; i++) {
      // 1. 计算 POW0
      const pow0 = computePow0()
      this.log.info({ attempt: i + 1, pow0: pow0 === 'fail' ? 'fail' : 'ok' }, 'POW0 已计算')

      // 2. 尝试 2Captcha 获取阿里云验证凭证
      let captchaParam: string | undefined
      let startPath = '/shopApi/common/captchastart'
      if (this.captchaKey) {
        try {
          captchaParam = await solveAliyunCaptcha(this.captchaKey, this.log)
          startPath = '/shopApi/Common/captchaStart'
        } catch (e) {
          this.log.warn({ error: errText(e) }, '2Captcha 解题失败，使用备用路径')
        }
      }
      const startHeaders: Record<string, string> = { 'X-Ld-Pow0': pow0 }
      if (captchaParam) startHeaders['captcha-verify-param'] = captchaParam

      // 3. 请求验证码图片
      const c = await this.request(startPath, { code: '' }, orderPage, startHeaders)
      const image = Buffer.from(await (await this.send(c.img_url, undefined, orderPage)).arrayBuffer())
      const code = await this.solve(image).catch(() => '')
      if (!/^[A-Za-z0-9]{4}$/.test(code)) {
        this.log.warn({ attempt: i + 1, length: code.length }, '验证码识别结果格式不对，重试')
        continue
      }
      const sign = createHash('md5')
        .update(createHash('md5').update(code + c.ip).digest('hex') + 'JING')
        .digest('hex')

      // 4. 提交验证码：smode=on 时用备用路径 + X-Ld-Pow
      const checkUrl = String(c.check_url ?? '')
      const checkKey = decodeURIComponent(/[?&]key=([^&#]*)/.exec(checkUrl)?.[1] ?? '')
      const checkPow = computePow(checkKey)
      const checkPath = checkUrl.replace('captchaCheck.html', 'captchacheck.html')
      const checkHeaders: Record<string, string> = { 'X-Ld-Pow': checkPow }

      const checked = await this.request(checkPath, { code, sign }, orderPage, checkHeaders).catch((e) => {
        if (/HTTP/.test(String(e?.message))) throw e
        return null
      })
      if (!checked?.ticket) {
        this.log.warn({ attempt: i + 1, code }, '验证码校验未通过，重试')
        continue
      }
      const keywords = this.contact
      await this.request('/shopApi/Order/list', { status: 999, current: 1, pageSize: 1, keywords, ticket: checked.ticket }, orderPage)
      this.verifiedAt = Date.now()
      this.persist()
      this.log.info({ attempt: i + 1, via: captchaParam ? '2captcha' : 'fallback' }, '店铺查询会话已建立')
      return
    }
    this.log.warn({ cooldownSeconds: sessionCooldown / 1000 }, '验证码连续识别失败，进入冷却')
    this.retryAt = Date.now() + sessionCooldown
    this.persist()
    throw new CheckoutError('验证码识别失败，稍后重试')
  }

  private async page(current: number, token: string) {
    const data = await this.request(
      '/shopApi/Shop/goodsList',
      { token, current, pageSize: 50, goods_type: 'card', keywords: '', category_id: '' },
      shopUrl(token),
    )
    const rows: Row[] = Array.isArray(data) ? data : data.list
    if (!Array.isArray(rows)) throw Error('商品页缺失')
    return { rows, total: data.total }
  }

  private async shopCatalog(info: ShopInfo, priority: number): Promise<Product[]> {
    const products = new Map<string, Product>()
    for (let current = 1; current <= 50; current++) {
      const { rows, total } = await this.page(current, info.token)
      for (const r of rows) {
        const p = product(r, info.token, priority, info.nickname)
        if (products.has(p.key)) throw Error('商品分页发生变化')
        products.set(p.key, { ...p, page: current })
      }
      if (total != null ? products.size === Number(total) : rows.length < 50)
        return [...products.values()].sort((a, b) => a.price - b.price)
      if (!rows.length) break
    }
    throw Error('店铺列表不完整')
  }

  /** 按店铺优先级返回全部商品。首选店铺失败时抛错，本轮暂停；备选店铺失败时跳过，只用已读到的店铺。 */
  async catalog(shops: ShopInfo[] = this.shops): Promise<Product[]> {
    const all: Product[] = []
    for (const [priority, info] of shops.entries()) {
      try {
        all.push(...(await this.shopCatalog(info, priority)))
      } catch (e) {
        this.log.warn({ shop: info.token, error: errText(e) }, priority === 0 ? '首选店铺读取失败，本轮暂停' : '备选店铺读取失败，已跳过')
        if (priority === 0) throw e
      }
    }
    return all
  }

  /** 添加店铺前的只读核对：读取第一页，再读第一个商品详情取得店铺昵称。 */
  async inspect(token: string): Promise<ShopInfo & { products: number }> {
    if (!/^[\w-]{3,80}$/.test(token)) throw Error('店铺地址格式错误')
    const { rows, total } = await this.page(1, token)
    const key = String(rows[0]?.goods_key ?? '')
    if (!/^[\w-]{3,80}$/.test(key)) throw Error('店铺没有可读取的商品，无法确认店铺昵称')
    const d = await this.request('/shopApi/Shop/goodsInfo', { goods_key: key, trade_no: '' }, origin + '/item/' + key)
    const nickname = String(d.user?.nickname ?? '').trim()
    if (!nickname || nickname.length > 60) throw Error('无法确认店铺昵称')
    return { token, nickname, products: Number(total ?? rows.length) }
  }

  async prepare(p: Product, quantity = p.min, contact?: string): Promise<Checkout> {
    if (!/^[\w-]{3,80}$/.test(p.shop) || !p.nickname) throw Error('商品发生变化')
    const token = p.shop
    const channels: Row[] = await this.request('/shopApi/Shop/getUserChannel', { token }, shopUrl(token))
    const candidates = channels.filter((c) => c.status == null || Number(c.status) === 1)
    const pick = (pattern: RegExp) => candidates.find((c) => pattern.test([c.show_name, c.name, c.code].join(' ')))
    const ali = pick(/支付宝|alipay/i)
    const channel = Number((ali ?? pick(/微信|wechat|wxpay/i))?.id)
    if (!Number.isSafeInteger(channel) || channel <= 0) throw Error('无付款渠道')
    const script: string = await this.request('/shopApi/Shop/buyerBlackJs?token=' + token, undefined, shopUrl(token))
    const src = script.match(/iframe\.src\s*=\s*['"]([^'"]+)/)?.[1] ?? '/shopApi/common/buyerBlackIframe'
    const frame: string = await this.request(src, undefined, shopUrl(token))
    const juuid = frame.match(/\bjuuid\s*=\s*['"]([\w-]{1,32})['"]/)?.[1]
    if (!juuid) throw Error('无付款身份')
    const d = await this.request('/shopApi/Shop/goodsInfo', { goods_key: p.key, trade_no: '' }, origin + '/item/' + p.key)
    if (contact !== undefined) validateContact(contact, String(d.contact_format || 'any').toLowerCase())
    const x = product({ ...d, goods_key: d.goods_key ?? p.key }, p.shop, p.priority, p.nickname)
    if (
      d.user?.nickname !== p.nickname ||
      Number(d.status) !== 1 ||
      x.key !== p.key ||
      x.title !== p.title ||
      x.price !== p.price ||
      x.min !== p.min ||
      (x.stock >= 0 && x.stock < quantity) ||
      d.extend?.query_password_status == null
    )
      throw Error('商品发生变化')
    // 商品详情经常没有库存。重新读取候选所在的整店分页，移页或库存不足时放弃本轮。
    const updated = (await this.page(p.page ?? 1, token)).rows
      .map((row) => product(row, p.shop, p.priority, p.nickname))
      .find((item) => item.key === p.key)
    if (
      !updated ||
      updated.reason ||
      updated.stock < quantity ||
      updated.price !== p.price ||
      updated.min !== p.min ||
      updated.title !== p.title
    )
      throw Error('商品库存或价格变化')
    return {
      juuid,
      channel,
      channelName: ali ? '支付宝' : '微信',
      password: Number(d.extend.query_password_status) === 1 ? this.queryPassword || randomBytes(5).toString('hex') : '',
    }
  }

  async buy(p: Product, quantity: number, contact: string, c: Checkout) {
    const r = await this.request(
      '/shopApi/Pay/order',
      {
        goods_key: p.key,
        quantity,
        contact,
        channel_id: c.channel,
        query_password: c.password,
        coupon_code: '',
        select_cards_ids: [],
        extend: { juuid: c.juuid },
      },
      origin + '/item/' + p.key,
    )
    const trade = String(r.trade_no ?? '')
    if (!/^[\w-]{1,160}$/.test(trade)) throw new CheckoutError('店铺未返回有效订单号')
    try {
      return { trade, url: paymentUrl(r.payurl ?? r.pay_url), amount: cents(r.total_amount) }
    } catch {
      throw new CheckoutError('店铺未返回可信付款链接', trade)
    }
  }

  private async orderInfo(o: { trade: string; password: string }): Promise<Row> {
    await this.session()
    const info = () =>
      this.request('/shopApi/Order/info', { trade_no: o.trade, query_password: o.password, dump: 1 }, orderPage)
    return info().catch(async (e) => {
      if (!this.contact || !String(e?.message).startsWith('需要会话验证')) throw e
      this.log.warn({ trade: o.trade }, '店铺提示会话失效，重新验证后重试')
      this.verifiedAt = 0
      this.persist()
      await this.session()
      return info()
    })
  }

  /** 提交订单售后。已有售后单或超过时限时不提交。 */
  async complain(o: { trade: string; password: string }, c: Complaint): Promise<ComplaintResult> {
    const d = await this.orderInfo(o)
    if (d.complaint && Number(d.complaint.status) !== -1) return 'exists'
    if (!d.can_complaint) return 'expired'
    const ref = origin + '/order/complaint/apply/' + o.trade
    const post = async (path: string, body?: Row, file?: ReturnType<typeof multipart>) => {
      const data = (await (await this.send(path, body, ref, file)).json().catch(() => null)) as Row | null
      if (Number(data?.code) !== 1) throw complaintError(data)
      return data!
    }
    const images: string[] = []
    for (const image of c.images.slice(0, 3)) {
      const url = String((await post('/shopApi/upload/file', undefined, multipart(image))).data?.url ?? '')
      if (!url) throw new CheckoutError('截图上传失败')
      images.push(url)
    }
    await post('/shopApi/Order/complaintOrder', {
      trade_no: o.trade,
      reason: '描述不符',
      content: c.content.slice(0, 200),
      contact: c.email,
      images,
      collect_image: '',
      query_pwd: c.password,
      email_code: '',
    })
    return 'submitted'
  }

  async delivery(o: {
    trade: string
    password: string
    key: string
    amount: number
    quantity: number
  }): Promise<string[] | 'closed' | 'paid' | null> {
    const d = await this.orderInfo(o)
    if (String(d.trade_no) !== o.trade) throw Error('订单号不匹配')
    if ([2, 3].includes(Number(d.status))) return 'closed'
    if (Number(d.status) !== 1) return null
    if (d.goods?.goods_key !== o.key || cents(d.total_amount) !== o.amount || Number(d.quantity) !== o.quantity)
      throw Error('订单内容不匹配')
    const cards = d.response?.cards
    if (!Array.isArray(cards) || cards.length < o.quantity) return 'paid'
    if (cards.length !== o.quantity || !cards.every((c) => typeof c === 'string' && !/[\r\n]/.test(c.trim())))
      throw Error('交付格式异常')
    return cards.map((c) => c.trim())
  }
}
