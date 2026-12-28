/**
 * 打开 sub2api 后台「质量运维」，截取指定账号某一轮检测的详情抽屉。
 * 用管理密钥读取页面数据：只给本站的 GET 管理接口加密钥，其他请求不发往后端写接口。
 *
 * @author wangzhong
 */
import { chromium, type Page } from 'playwright'
import type { Capture } from '../services/complaint'

const user = { id: 1, email: 'admin@local', username: 'admin', role: 'admin', status: 'active', balance: 0, concurrency: 1 }

/** 页面按北京时间显示检测开始时间，用它定位记录行。 */
export const roundLabel = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })

/** 逐条点开本轮回答，停在判题「答案不符」的那条。抽屉默认选中第 1 条，它可能是通过的。 */
async function selectMismatch(page: Page) {
  const answers = page.locator('.result-navigation button')
  await answers.first().waitFor()
  const total = await answers.count()
  for (let i = 0; i < total; i++) {
    const answer = answers.nth(i)
    await answer.dispatchEvent('click')
    // 回答读到后，列表里的「点击读取」才换成判定结果。
    await answer.filter({ hasNotText: '点击读取' }).waitFor()
    if (!(await answer.innerText()).includes('答案不符')) continue
    await page.getByTestId('quality-result-badge').filter({ hasText: '答案不符' }).waitFor()
    return
  }
  throw Error('本轮没有答案不符的回答')
}

export function qualityScreenshot(baseUrl: string, adminKey: string): Capture {
  return async (account, record) => {
    const browser = await chromium.launch()
    try {
      const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' })
      await context.addInitScript((u) => {
        localStorage.setItem('auth_token', 'readonly')
        localStorage.setItem('auth_user', JSON.stringify(u))
        localStorage.setItem('sub2api_locale', 'zh')
        // 新手引导的遮罩会挡住点击，且弹出时间不固定：让页面读到「已看过」。
        const get = Storage.prototype.getItem
        Storage.prototype.getItem = function (key: string) {
          return key.startsWith('admin_guide_') ? 'true' : get.call(this, key)
        }
      }, user)
      await context.route(baseUrl + '/api/v1/**', async (route) => {
        const request = route.request()
        const path = new URL(request.url()).pathname
        if (path.endsWith('/auth/me')) return route.fulfill({ json: { code: 0, data: user } })
        if (path.includes('/settings/public')) return route.continue()
        if (path.includes('/admin/') && request.method() === 'GET')
          return route.continue({ headers: { ...request.headers(), authorization: '', 'x-api-key': adminKey } })
        return route.fulfill({ json: { code: 0, data: {} } })
      })
      const page = await context.newPage()
      page.setDefaultTimeout(60000)
      await page.goto(baseUrl + '/admin/account-quality', { waitUntil: 'networkidle', timeout: 60000 })
      await page.getByPlaceholder('搜索账号、模型或规则编号').fill(account.label)
      // 页面面板互相遮挡时鼠标点不到（账号列表会被压成一条缝），直接向元素派发点击事件。
      await page.getByText(account.label).first().dispatchEvent('click')
      await page
        .locator('tr, li, article, [class*=operation]')
        .filter({ hasText: roundLabel(record.at) })
        .filter({ hasText: '详情' })
        .last()
        .getByText('详情')
        .first()
        .dispatchEvent('click')
      // 抽屉里必须是这个账号的失败回答，否则不截图。
      await page.getByText('检测轮次详情').waitFor()
      await selectMismatch(page)
      await page.getByText('实际回答').waitFor()
      await page.waitForTimeout(500)
      return await page.screenshot({ type: 'png', clip: { x: 448, y: 0, width: 1152, height: 760 } })
    } finally {
      await browser.close()
    }
  }
}
