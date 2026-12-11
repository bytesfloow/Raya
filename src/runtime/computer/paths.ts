/**
 * 全局工作目录的路径工具。
 *
 * 现在只有一个全局工作目录：相对路径以它为基准，绝对路径原样使用。
 * 保护规则不变——受保护路径（数据库、密钥 / 保险库文件）读写都拒绝，
 * 只读路径（技能目录）可读不可写。
 *
 * 这里只放纯函数：路径比较一律先规范化（Windows 下大小写不敏感），
 * `..` 会在规范化时被折叠，避免穿越绕过保护规则。
 */
import path from 'node:path'

/** 去掉首尾引号。 */
export function stripQuotes(token: string): string {
  const value = token.trim()
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return value.slice(1, -1)
  }
  return value
}

/** 展开 `%VAR%`、`$env:VAR` 与 `~`。 */
export function expandEnvVars(token: string): string {
  let value = token.replace(/^~(?=$|[\\/])/, process.env.USERPROFILE ?? process.env.HOME ?? '~')
  value = value.replace(/%([^%]+)%/g, (match, name: string) => {
    const found = process.env[name]
    return found ?? match
  })
  value = value.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (match, name: string) => {
    const found = process.env[name]
    return found ?? match
  })
  return value
}

/**
 * 比较用的规范化：解析成绝对路径（`..` 会被折叠）、去掉结尾分隔符，
 * Windows 下转小写以忽略大小写。
 */
function normalizeForCompare(target: string): string {
  const resolved = path.resolve(target)
  const trimmed =
    resolved.length > 1 && (resolved.endsWith('\\') || resolved.endsWith('/'))
      ? resolved.replace(/[\\/]+$/, '')
      : resolved
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

/** target 是否等于 base，或落在 base 之下。 */
export function isPathInside(base: string, target: string): boolean {
  const root = normalizeForCompare(base)
  const candidate = normalizeForCompare(target)
  if (candidate === root) return true
  return candidate.startsWith(root + path.sep)
}

/** 是否命中受保护路径（数据库、密钥 / 保险库文件）：读写都要拒绝。 */
export function isPathProtected(protectedPaths: readonly string[], target: string): boolean {
  return protectedPaths.some((guard) => isPathInside(guard, target))
}

/** 是否命中只读路径（技能目录）：可读不可写。 */
export function isPathReadOnly(readOnlyPaths: readonly string[], target: string): boolean {
  return readOnlyPaths.some((guard) => isPathInside(guard, target))
}

/**
 * 相对路径按工作目录解析，绝对路径原样使用。
 * 两种情况都会先规范化（`..` 被折叠），保护规则才能比对到同一路径。
 */
export function resolveWorkingPath(workingDir: string, inputPath: string): string {
  return path.resolve(workingDir, inputPath)
}
