/**
 * 通过 Playwright 浏览器完成店铺验证。
 * 当 HTTP 直连的小写备用路径（全站名额）被耗尽时回退到此方案：
 * 浏览器原生加载 esa-captcha.js → AliyunCaptcha 自动通过 → captchaStart 走原版路径。
 * @author wangzhong
 */
import { createHash } from 'node:crypto'
import type { Log } from '../lib/log'
import type { Solver } from './ldxp-shop'

const origin = 'https://wzyp.cn'
const orderPage = origin + '/order'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

interface BrowserVerifyResult {
  cookies: Map<string, string>
  ticket: string
}

export async function browserVerify(
  proxy: string,
  contact: string,
  solve: Solver,
  log: Log,
): Promise<BrowserVerifyResult> {
  const { chromium } = await import('playwright')
  log.info({}, '启动浏览器验证（AliyunCaptcha）')

  const browser = await chromium.launch({
    headless: true,
    args: [`--proxy-server=${proxy}`, '--disable-blink-features=AutomationControlled'],
  })

  try {
    const ctx = await browser.newContext({
      userAgent: UA,
      viewport: { width: 1920, height: 1080 },
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
    })
    await ctx.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false })
      ;(window as any).chrome = { runtime: {}, loadTimes: () => ({}), csi: () => ({}) }
    })

    const page = await ctx.newPage()

    let startData: any = null
    let checkData: any = null
    page.on('response', async (res) => {
      const u = res.url()
      if (/captchastart/i.test(u)) {
        try {
          const body = await res.json()
          if (body.code === 1 && body.data) startData = body.data
        } catch {}
      }
      if (/captchacheck/i.test(u)) {
        try {
          const body = await res.json()
          if (body.code === 1 && body.data) checkData = body.data
        } catch {}
      }
    })

    await page.goto(orderPage, { waitUntil: 'networkidle', timeout: 30000 })
    await page.waitForTimeout(3000)

    await page.mouse.move(600 + Math.random() * 200, 300 + Math.random() * 200)
    await page.waitForTimeout(200)

    const input = page.locator('input[placeholder="请输入预留联系方式/订单号"]')
    await input.click()
    for (const ch of contact) {
      await page.keyboard.type(ch, { delay: 40 + Math.random() * 40 })
    }
    await page.waitForTimeout(300)
    await page.locator('button:has-text("查询订单")').click()
    log.info({}, '浏览器：已输入联系方式并点击查询')

    await page.waitForSelector('#aliyunCaptcha-checkbox-body', { timeout: 10000 }).catch(() => {})
    await page.waitForTimeout(1000)

    const cb = await page.locator('#aliyunCaptcha-checkbox-body').boundingBox()
    if (cb) {
      await page.mouse.move(cb.x + 100, cb.y - 30)
      await page.waitForTimeout(200)
      await page.mouse.click(cb.x + 20 + Math.random() * 50, cb.y + 10 + Math.random() * 15)
    }

    for (let i = 0; i < 20 && !startData; i++) await page.waitForTimeout(1000)
    if (!startData) throw new Error('浏览器验证：captchaStart 超时')

    log.info({}, '浏览器：captchaStart 成功，OCR 验证码')

    await page.waitForTimeout(500)
    const imgBase64: string = await page.evaluate(async (url: string) => {
      const r = await fetch(url)
      const blob = await r.blob()
      return new Promise<string>((resolve) => {
        const reader = new FileReader()
        reader.onloadend = () => resolve((reader.result as string).split(',')[1])
        reader.readAsDataURL(blob)
      })
    }, startData.img_url)

    const imgBuf = Buffer.from(imgBase64, 'base64')
    const code = await solve(imgBuf).catch(() => '')
    if (!/^[A-Za-z0-9]{4}$/.test(code)) throw new Error('浏览器验证：OCR 识别失败')

    log.info({ code }, '浏览器：验证码已识别')

    const codeInput = page.locator('input[placeholder="输入验证码"]')
    await codeInput.click()
    await codeInput.type(code, { delay: 50 })
    await page.waitForTimeout(300)
    await page.locator('button:has-text("确定")').click()

    for (let i = 0; i < 20 && !checkData; i++) await page.waitForTimeout(1000)
    if (!checkData?.ticket) throw new Error('浏览器验证：captchaCheck 超时或无 ticket')

    log.info({}, '浏览器：captchaCheck 成功')

    const rawCookies = await ctx.cookies(origin)
    const cookies = new Map<string, string>()
    for (const c of rawCookies) cookies.set(c.name, c.value)

    return { cookies, ticket: checkData.ticket }
  } finally {
    await browser.close()
  }
}
