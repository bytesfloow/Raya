/**
 * 验收脚本用的 safeStorage 替身：只做可逆的 base64 包装，不接触真实 DPAPI。
 * 真实加解密路径由 scripts/verify-safe-storage.ts 覆盖。
 */
const safeStorage = {
  async isAsyncEncryptionAvailable() {
    return true
  },
  async encryptStringAsync(text) {
    return Buffer.from(`stub:${text}`, 'utf8')
  },
  async decryptStringAsync(buffer) {
    const text = Buffer.from(buffer).toString('utf8')
    return { result: text.startsWith('stub:') ? text.slice('stub:'.length) : text }
  }
}

module.exports = { safeStorage }
