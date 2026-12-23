/** pnpm build && pnpm --filter @cpr-tool/server exec tsx test/restock-browser.ts */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { chromium } from 'playwright'
import { buildApp } from '../src/app'
import { startFakeSub2api } from './fake-sub2api'
import { stubAuthSite } from './fake-auth-site'

const fake = await startFakeSub2api('KEY')
const { app } = await buildApp({
  config: {
    sub2apiUrl: fake.url,
    sub2apiAdminKey: 'KEY',
    toolSecret: Buffer.alloc(32, 1),
    toolToken: null,
    host: '127.0.0.1',
    port: 0,
    authSiteUrl: '',
    sessionSiteUrl: '',
    batchSize: 2,
    batchTimeoutMs: 2000,
    headless: true,
    dbPath: ':memory:',
    publicDir: resolve('public'),
  },
  authSite: stubAuthSite(),
})
const url = await app.listen({ host: '127.0.0.1', port: 0 })
const browser = await chromium.launch()
try {
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(url + '/restock')
  await page.getByText('添加分组', { exact: true }).click()
  await page.getByText('codex', { exact: true }).first().waitFor()
  await page.getByText('目标并发', { exact: true }).waitFor()
  await page.getByText('排除降智', { exact: true }).waitFor()
  await page.route('**/api/restock/preview',async route=>{
    const data=route.request().postDataJSON()
    assert.equal(data.rule.targetConcurrency,100)
    assert.equal(data.rule.excludeDegraded,true)
    await route.fulfill({json:{data:{available:48,target:100,quantity:1,message:'试算 1 个',product:null}}})
  })
  await page.getByRole('button',{name:'试算选品'}).click()
  await page.getByText('试算结果 · 未下单').waitFor()
  await page.getByRole('button', { name: '保存策略' }).click()
  await page.getByText('策略已保存').waitFor()
  await page.getByRole('button', { name: '添加时间段' }).click()
  await page.getByRole('button', { name: '保存策略' }).click()
  await page.getByText('当前生效：').or(page.getByText('北京时间。重叠时')).first().waitFor()
  await page.getByText('修改尚未保存').waitFor({ state: 'hidden' })
  await page.reload()
  await page.getByText('codex', { exact: true }).first().waitFor()
  assert.equal(await page.getByPlaceholder('HH:MM').first().inputValue(), '23:00')
  await page.getByText('商品监控', { exact: true }).first().click()
  await page.getByText('扫描店铺', { exact: true }).waitFor()
  await page.getByText('采购订单', { exact: true }).first().click()
  await page.getByText('近 30 天没有订单').waitFor()
  assert.deepEqual(errors, [])
  console.log('Restock browser smoke passed')
} finally {
  await browser.close()
  await app.close()
  await fake.close()
}
