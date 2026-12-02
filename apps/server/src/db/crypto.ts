import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/**
 * AES-256-GCM 字段加密。密文布局：iv(12) | tag(16) | ciphertext。
 * @author wangzhong
 */
const IV_LEN = 12
const TAG_LEN = 16

export class FieldCrypto {
  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new Error('加密密钥必须是 32 字节')
  }

  encrypt(plain: string): Buffer {
    const iv = randomBytes(IV_LEN)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), body])
  }

  decrypt(blob: Buffer): string {
    const iv = blob.subarray(0, IV_LEN)
    const tag = blob.subarray(IV_LEN, IV_LEN + TAG_LEN)
    const body = blob.subarray(IV_LEN + TAG_LEN)
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
  }
}
