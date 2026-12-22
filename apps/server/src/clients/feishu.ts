import QRCode from 'qrcode'
import { createHash } from 'node:crypto'
import { paymentUrl } from './ldxp-shop'

interface BotConfig {
  appId?: string
  secret?: string
  openId?: string
  email?: string
}
export class Feishu {
  constructor(
    private readonly config: BotConfig,
    private readonly http: typeof fetch = fetch,
  ) {}
  get ready() {
    const { appId, secret, openId, email } = this.config
    return Boolean(
      appId && secret && (openId ? !email && /^ou_[\w-]+$/.test(openId) : /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email ?? '')),
    )
  }
  private async post(path: string, data: FormData | object, token?: string) {
    const headers: Record<string, string> = {}
    if (token) headers.Authorization = 'Bearer ' + token
    if (!(data instanceof FormData)) headers['Content-Type'] = 'application/json'
    const res = await this.http('https://open.feishu.cn/open-apis/' + path, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      headers,
      body: data instanceof FormData ? data : JSON.stringify(data),
    })
    const result = (await res.json()) as { code: number; msg?: string; tenant_access_token?: string; data?: { image_key?: string } }
    // 只带状态码、飞书错误码和飞书返回的简短说明，不含令牌或请求内容。
    if (!res.ok || result.code !== 0)
      throw Error('飞书请求失败（HTTP ' + res.status + '，代码 ' + result.code + '：' + String(result.msg ?? '').slice(0, 80) + '）')
    return result
  }

  async send(text: string, id: string, url?: string, title = 'Sub2API 自动补货') {
    if (!this.ready) throw Error('飞书未配置')
    const { appId, secret, openId, email } = this.config
    const auth = await this.post('auth/v3/tenant_access_token/internal', { app_id: appId, app_secret: secret })
    const token = auth.tenant_access_token
    if (!token) throw Error('飞书认证失败')
    const rows: object[][] = [[{ tag: 'text', text }]]
    if (url) {
      const href = paymentUrl(url)
      const png = await QRCode.toBuffer(href, { width: 420 })
      const form = new FormData()
      form.append('image_type', 'message')
      form.append('image', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'pay.png')
      const image = await this.post('im/v1/images', form, token)
      if (!image.data?.image_key) throw Error('二维码上传失败')
      rows.push([{ tag: 'a', text: '核对订单并付款', href }], [{ tag: 'img', image_key: image.data.image_key }])
    }
    await this.post(
      'im/v1/messages?receive_id_type=' + (openId ? 'open_id' : 'email'),
      {
        receive_id: openId || email,
        msg_type: 'post',
        uuid: createHash('sha256').update(id).digest('hex').slice(0, 36),
        content: JSON.stringify({ zh_cn: { title, content: rows } }),
      },
      token,
    )
  }
}
