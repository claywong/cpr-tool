import { PlaywrightAuthSiteClient } from './clients/auth-site-client'
import { SessionStudioClient } from './clients/session-studio-client'
import { buildApp } from './app'
import { ConfigError, loadConfigFromDotenv } from './config'

/**
 * 入口。缺少必填配置时打印原因并以非 0 退出。
 * @author wangzhong
 */
async function main(): Promise<void> {
  let config
  try {
    config = loadConfigFromDotenv()
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`配置错误：${e.message}`)
      process.exit(1)
    }
    throw e
  }
  const { app, guard, safety, restock } = await buildApp({
    config,
    authSite: {
      convert: new PlaywrightAuthSiteClient(config.authSiteUrl, config.headless),
      session: new SessionStudioClient(config.sessionSiteUrl, config.headless),
    },
  })
  // 优雅退出：关闭数据库使 WAL 检查点落盘，避免丢失最近写入。
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void app.close().finally(() => process.exit(0))
    })
  }
  await app.listen({ host: config.host, port: config.port })
  guard.start()
  safety.start()
  restock.start()
}

void main()
