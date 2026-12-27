import { config as loadDotenv } from 'dotenv'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertProxyUrl } from './lib/proxy-fetch'

/**
 * 应用配置。
 * @author wangzhong
 */
export interface AppConfig {
  sub2apiUrl: string
  sub2apiAdminKey: string
  toolSecret: Buffer
  toolToken: string | null
  host: string
  port: number
  /** 转换站（协议登录）地址 */
  authSiteUrl: string
  /** Session Studio（失效重登）地址 */
  sessionSiteUrl: string
  batchSize: number
  batchTimeoutMs: number
  /** 导入后等待质量计划并触发首次降智检测的最长毫秒数，0 关闭。 */
  qualityWaitMs?: number
  headless: boolean
  dbPath: string
  publicDir: string
  restock?: {
    appId?: string
    secret?: string
    openId?: string
    email?: string
    contact?: string
    queryPassword?: string; complaintEmail?: string; complaintPassword?: string
    /** 店铺请求使用的 HTTP 代理。店铺 CDN 会拦截部分机房出口，需要时用它换出口。 */
    shopProxy?: string
    /** 2Captcha API Key，用于解决店铺阿里云验证。 */
    captchaKey?: string
  }
}

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

export class ConfigError extends Error {}

/** 从环境变量读取配置，缺少必填项时抛出 ConfigError。 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const missing: string[] = []
  const need = (name: string): string => {
    const value = env[name]?.trim()
    if (!value) missing.push(name)
    return value ?? ''
  }
  const sub2apiUrl = need('sub2api_url').replace(/\/+$/, '')
  const sub2apiAdminKey = need('sub2api_adminkey')
  const secretRaw = need('TOOL_SECRET')
  if (missing.length > 0) {
    throw new ConfigError(`缺少必填配置：${missing.join('、')}（请检查 .env）`)
  }
  const shopProxy = env.SHOP_PROXY?.trim()
  if (shopProxy) {
    try {
      assertProxyUrl(shopProxy)
    } catch (e) {
      throw new ConfigError((e as Error).message)
    }
  }
  const toolSecret = Buffer.from(secretRaw, 'base64')
  if (toolSecret.length !== 32) {
    throw new ConfigError('TOOL_SECRET 必须是 32 字节的 base64 字符串（可用 `openssl rand -base64 32` 生成）')
  }
  return {
    sub2apiUrl,
    sub2apiAdminKey,
    toolSecret,
    toolToken: env.TOOL_TOKEN?.trim() || null,
    host: env.TOOL_HOST?.trim() || '127.0.0.1',
    port: Number(env.TOOL_PORT ?? 3210),
    authSiteUrl: env.AUTH_SITE_URL?.trim() || 'https://convert.yaoheqi.xyz/',
    sessionSiteUrl: env.SESSION_SITE_URL?.trim() || 'https://session.ameng2027.xyz/',
    batchSize: Number(env.BATCH_SIZE ?? 10),
    batchTimeoutMs: Number(env.BATCH_TIMEOUT_MS ?? 20 * 60 * 1000),
    qualityWaitMs: Number(env.QUALITY_WAIT_MS ?? 90 * 1000),
    headless: (env.HEADLESS ?? 'true') !== 'false',
    dbPath: env.DB_PATH?.trim() || resolve(rootDir, 'data/cpr-tool.db'),
    restock: {
      queryPassword: env.RESTOCK_QUERY_PASSWORD,
      shopProxy: shopProxy || undefined,
      captchaKey: env.TWOCAPTCHA_KEY?.trim() || undefined,
      complaintEmail: env.RESTOCK_COMPLAINT_EMAIL?.trim(),
      complaintPassword: env.RESTOCK_COMPLAINT_PASSWORD?.trim(),
      appId: env.RESTOCK_FEISHU_APP_ID?.trim(), secret: env.RESTOCK_FEISHU_APP_SECRET?.trim(),
      email: env.RESTOCK_FEISHU_EMAIL?.trim(), openId: env.RESTOCK_FEISHU_OPEN_ID?.trim(), contact: env.RESTOCK_CONTACT?.trim(),
    },
    publicDir: resolve(rootDir, 'apps/server/public'),
  }
}

/** 加载项目根目录的 .env 后读取配置。 */
export function loadConfigFromDotenv(): AppConfig {
  loadDotenv({ path: resolve(rootDir, '.env'), quiet: true })
  return loadConfig()
}
