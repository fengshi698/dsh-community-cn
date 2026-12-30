/** Anonymous distribution endpoints shared by package managers and pinned tools. */
import type { Source } from './types.ts'

/** Python simple indexes and wheel paths use the same prefixes. */
export const pythonMirrors = [
  'https://pypi.tuna.tsinghua.edu.cn',
  'https://mirrors.aliyun.com/pypi',
  'https://mirrors.ustc.edu.cn/pypi',
  'https://mirrors.cloud.tencent.com/pypi',
  'https://repo.huaweicloud.com/repository/pypi',
] as const

/** Public npm registry prefixes, including registries hosted below a path. */
export const npmMirrors = [
  'https://registry.npmmirror.com',
  'https://mirrors.cloud.tencent.com/npm',
  'https://repo.huaweicloud.com/repository/npm',
] as const

/**
 * Pair anonymous mirrors with the original distribution server, always last.
 * @param kind - Registry owning the package.
 * @param path - Exact release file path starting with a slash.
 * @returns Permitted sources for an independently pinned artifact.
 */
export function packageSources(kind: 'npm' | 'python', path: string): Source[] {
  const hosts = kind === 'npm' ? [...npmMirrors, 'https://registry.npmjs.org'] : [...pythonMirrors, 'https://files.pythonhosted.org']
  return hosts.map(host => ({ url: host + path, redirects: host === 'https://registry.npmmirror.com' ? ['cdn.npmmirror.com'] : [] }))
}
