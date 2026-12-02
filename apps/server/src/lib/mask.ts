/**
 * 脱敏工具。日志、SSE、API 响应不得出现密码、MFA 密钥、RT。
 * @author wangzhong
 */

/** 邮箱脱敏：保留首字符和域名，例如 `o***@gmail.com`。 */
export function maskEmail(email: string): string {
  const at = email.indexOf('@')
  if (at <= 0) return '***'
  return `${email[0]}***${email.slice(at)}`
}

const RT_PATTERN = /rt_[A-Za-z0-9._~+/=-]{8,}/g
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g

/**
 * 清除文本中的令牌与已知机密。
 * @param text 待清理文本
 * @param secrets 需要额外清除的字面量（密码、MFA 密钥等）
 */
export function scrub(text: string, secrets: string[] = []): string {
  let out = text.replace(RT_PATTERN, '***').replace(JWT_PATTERN, '***')
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join('***')
  }
  return out.length > 500 ? `${out.slice(0, 500)}…` : out
}
