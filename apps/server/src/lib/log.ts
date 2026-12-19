/** 与 pino 兼容的最小日志接口，测试里不传则静默。 */
export interface Log {
  info(fields: object, message: string): void
  warn(fields: object, message: string): void
}
export const noopLog: Log = { info() {}, warn() {} }

/** 只取错误名称和消息（含底层原因代码），不记录堆栈、请求体或响应体。 */
export function errText(e: unknown): string {
  if (!(e instanceof Error)) return String(e).slice(0, 200)
  const cause = (e as { cause?: { code?: string; message?: string } }).cause
  const extra = cause?.code ?? cause?.message
  return (e.name + ': ' + e.message + (extra ? '（' + extra + '）' : '')).slice(0, 300)
}

export interface LogEntry {
  time: number
  level: 'info' | 'warn'
  module: string
  message: string
  fields: Record<string, unknown>
}

/** 内存环形缓冲，保存最近的运行日志供页面查看。重启后清空。 */
export class LogBuffer {
  private items: LogEntry[] = []
  constructor(private max = 300) {}

  /** 返回同时写入原日志器和缓冲的日志器。 */
  wrap(base: Log, module: string): Log {
    const add = (level: LogEntry['level']) => (fields: object, message: string) => {
      this.items.push({ time: Date.now(), level, module, message, fields: { ...fields } })
      if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max)
      base[level](fields, message)
    }
    return { info: add('info'), warn: add('warn') }
  }

  /** 最新的在前。 */
  list(limit = 200): LogEntry[] {
    return this.items.slice(-limit).reverse()
  }
}
