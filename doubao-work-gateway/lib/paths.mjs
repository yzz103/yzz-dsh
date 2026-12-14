/**
 * 插件的数据目录。
 *
 * contexts/ 和 diagnostics/ 都挂在它下面，所以必须只有一处定义——
 * 之前 lib/context.mjs 和 lib/diag.mjs 各写了一份一模一样的 cacheRoot()，
 * 改一处忘另一处就会让两类文件散到不同目录里。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 插件数据根目录。可用 DOUBAO_WORK_CACHE 覆盖。 */
export function cacheRoot() {
  if (process.env.DOUBAO_WORK_CACHE) return process.env.DOUBAO_WORK_CACHE
  if (process.platform === 'win32') {
    return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'magpie-doubao-work-auth')
  }
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'magpie-doubao-work-auth')
}
