/**
 * 解析 `邮箱----密码----MFA密钥` 文本。
 * 只取前三段，第三段之后的内容（例如接码链接）一律丢弃，不保存。
 * @author wangzhong
 */
export interface ParsedAccount {
  email: string
  password: string
  mfaSecret: string
}

export interface SkippedLine {
  line: number
  reason: string
}

export interface ParseResult {
  accounts: ParsedAccount[]
  skipped: SkippedLine[]
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const SEPARATOR = '----'

/** 解析文本；空行忽略；格式错误或邮箱重复的行记入 skipped（不含机密内容）。 */
export function parseAccountLines(text: string): ParseResult {
  const accounts: ParsedAccount[] = []
  const skipped: SkippedLine[] = []
  const seen = new Set<string>()
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim()
    if (!line) return
    const lineNo = index + 1
    const parts = line.split(SEPARATOR)
    if (parts.length < 3) {
      skipped.push({ line: lineNo, reason: '格式必须以 邮箱----密码----MFA密钥 开头' })
      return
    }
    const [email, password, mfaSecret] = parts.map((p) => p.trim())
    if (!EMAIL_RE.test(email)) {
      skipped.push({ line: lineNo, reason: '邮箱格式不正确' })
      return
    }
    if (!password || !mfaSecret) {
      skipped.push({ line: lineNo, reason: '密码和 MFA 密钥均不能为空' })
      return
    }
    const key = email.toLowerCase()
    if (seen.has(key)) {
      skipped.push({ line: lineNo, reason: '输入中邮箱重复' })
      return
    }
    seen.add(key)
    accounts.push({ email: key, password, mfaSecret })
  })
  return { accounts, skipped }
}
