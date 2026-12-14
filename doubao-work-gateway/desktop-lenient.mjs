/**
 * 宽容版「从豆包桌面客户端读登录态」。
 *
 * 背景（2026-12-14 实测）：上游 lib/desktop.mjs 的 readClientIdentity 用的是
 * 一条 `__tea_cache_tokens_...` 正则，要求 JSON 结尾紧跟非可打印字符；本机
 * 客户端写出的 leveldb 记录里 JSON 后面跟着可打印字符（`3\f...`），正则匹配
 * 不到 → webId / teaUuid 空 → importDesktop 直接抛
 *   「客户端标识 webId 缺失或无效（空）。请在豆包工作里打开一次对话页再重试。」
 *
 * 其实记录就在 000184.ldb 里：web_id=7698680532204668450、
 * user_unique_id=2026102017322108FDC2127C5FA3949D1D、aid=2018。
 *
 * 这里不去改上游 lib（升级时整目录覆盖），只在网关侧自写一个「宽松扫描」：
 *   - 找到 `__tea_cache_tokens_<aid>` 之后第一个 `{`，做花括号配对取 JSON；
 *   - 只要有 web_id / user_unique_id 就算数，不检查结尾字符；
 *   - 取 timestamp 最大的一条。
 * 读 Cookie 的解密逻辑与上游一致（DPAPI 主密钥 + AES-256-GCM + host 摘要）。
 */
import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm, writeFile, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { unprotect } from './lib/dpapi.mjs'
import { readCookies } from './lib/sqlite.mjs'
import { _internal } from './lib/desktop.mjs'
import { clientInfoFromCookies } from './lib/cookie-import.mjs'

const DPAPI_PREFIX = Buffer.from('DPAPI', 'ascii')

async function readLocalState(userDataDir) {
  try {
    return JSON.parse(await readFile(join(userDataDir, 'Local State'), 'utf8'))
  } catch (cause) {
    if (cause.code === 'ENOENT') throw new Error(`在 ${userDataDir} 找不到豆包客户端配置（Local State）。`)
    throw new Error(`读取 Local State 失败：${cause.message}`)
  }
}

async function masterKey(state) {
  const encoded = state?.os_crypt?.encrypted_key
  if (!encoded) throw new Error('Local State 里没有 os_crypt.encrypted_key。')
  const raw = Buffer.from(encoded, 'base64')
  if (!raw.subarray(0, 5).equals(DPAPI_PREFIX)) throw new Error('encrypted_key 不是 DPAPI 格式。')
  const key = await unprotect(raw.subarray(5))
  if (key.length !== 32) throw new Error(`主密钥长度异常：${key.length} 字节。`)
  return key
}

/** 读 cookies 数据库（复制到临时目录，合并 -wal/-shm），返回解析好的 Cookie 数组 */
async function readDesktopCookies(userDataDir, profile) {
  const profileDir = join(userDataDir, profile)
  const temp = await mkdtemp(join(tmpdir(), 'doubao-gateway-cookies-'))
  let rows
  try {
    const snapshot = join(temp, 'Cookies')
    let source
    for (const candidate of [join(profileDir, 'Network', 'Cookies'), join(profileDir, 'Cookies')]) {
      try { await copyFile(candidate, snapshot); source = candidate; break }
      catch (error) {
        if (error.code === 'ENOENT') continue
        if (error.code === 'EBUSY' || error.code === 'EPERM' || error.code === 'EACCES') {
          try { await writeFile(snapshot, await readFile(candidate)); source = candidate; break }
          catch { throw new Error('豆包客户端正在运行，Cookies 文件被锁住。请完全退出豆包客户端后再试，或改用粘贴 Cookie。') }
        }
        throw error
      }
    }
    if (!source) throw new Error(`配置 ${profile} 里没有 Cookies 文件，请确认客户端已登录。`)
    for (const suffix of ['-wal', '-shm']) {
      try { await copyFile(`${source}${suffix}`, `${snapshot}${suffix}`) } catch { /* 没有正常 */ }
    }
    rows = (await readCookies(snapshot)).rows
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
  return rows
}

function decryptAll(key, rows) {
  const cookies = []
  for (const row of rows) {
    const domain = String(row.host || '')
    if (domain !== 'doubao.com' && !domain.endsWith('.doubao.com') && !domain.endsWith('bytedance.com')) continue
    let value = row.value || ''
    if (!value && row.encrypted?.length) {
      try { value = _internal.decryptValue(key, Buffer.from(row.encrypted), domain) } catch { /* 再试 */ }
      if (!value) {
        try { value = _internal.decryptValue(key, Buffer.from(row.encrypted), domain.replace(/^\./, '')) } catch { /* skip */ }
      }
    }
    if (!value) continue
    cookies.push({
      name: row.name, value, domain: domain.replace(/^\./, ''), path: row.path || '/',
      expires: row.expires || 0, secure: Boolean(row.secure), httpOnly: Boolean(row.httpOnly),
    })
  }
  return cookies
}

/** 从一段 latin1 文本里找 __tea_cache_tokens_<aid> 后面紧跟的 JSON 对象 */
function scanTokens(text, out) {
  const re = /__tea_cache_tokens_(\d+)/g
  let m
  while ((m = re.exec(text))) {
    const from = m.index + m[0].length
    const brace = text.indexOf('{', from)
    if (brace < 0 || brace - from > 200) continue
    // 花括号配对（跳过字符串内的括号与转义）
    let depth = 0, inStr = false, esc = false
    for (let i = brace; i < text.length && i < brace + 4000; i++) {
      const c = text[i]
      if (inStr) {
        if (esc) esc = false
        else if (c === '\\') esc = true
        else if (c === '"') inStr = false
        continue
      }
      if (c === '"') inStr = true
      else if (c === '{') depth++
      else if (c === '}') {
        depth--
        if (depth === 0) {
          try {
            const obj = JSON.parse(Buffer.from(text.slice(brace, i + 1), 'latin1').toString('utf8'))
            if (obj && (obj.web_id != null || obj.user_unique_id != null)) {
              out.push({ aid: m[1], tokens: obj })
            }
          } catch { /* 不是合法 JSON，跳过 */ }
          break
        }
      }
    }
    re.lastIndex = brace
  }
}

async function scanLeveldbDir(dir, out) {
  let names
  try { names = await readdir(dir) } catch { return }
  for (const name of names) {
    if (!/\.(log|ldb)$/.test(name)) continue
    let raw
    try { raw = await readFile(join(dir, name)) } catch { continue }
    scanTokens(raw.toString('latin1'), out)
  }
}

/** 在所有 profile 里找 tea cache 标识，取 timestamp 最新的一条 */
export async function findIdentityTokens(userDataDir) {
  let names
  try { names = await readdir(userDataDir) } catch { return undefined }
  const profiles = names.filter((n) => /^(Default|Profile \d+)$/i.test(n))
  const out = []
  for (const profile of profiles) {
    await scanLeveldbDir(join(userDataDir, profile, 'Local Storage', 'leveldb'), out)
  }
  const usable = out.filter((c) => c.tokens.web_id != null && c.tokens.user_unique_id != null)
  const pool = usable.length ? usable : out
  if (!pool.length) return undefined
  pool.sort((a, b) => (Number(b.tokens.timestamp) || 0) - (Number(a.tokens.timestamp) || 0))
  return pool[0]
}

/**
 * 宽容版 importDesktop。
 * @returns {{profile:string, cookies:Array, clientInfo:object, clientVersion:string}}
 */
export async function importDesktopLenient(userDataDir, wantedProfile = 'auto') {
  const state = await readLocalState(userDataDir)
  let profile = wantedProfile && wantedProfile !== 'auto' ? wantedProfile : (state?.profile?.last_used || 'Default')
  let rows = await readDesktopCookies(userDataDir, profile)
  let key = await masterKey(state)
  let cookies = decryptAll(key, rows)
  if (!cookies.some((c) => (c.name === 'sessionid' || c.name === 'sessionid_ss') && c.value)) {
    throw new Error('该 profile 没有豆包登录会话（找不到 sessionid）。请先在豆包客户端登录。')
  }

  const deviceId = String(state?.aha?.device?.device_id ?? '')
  const hit = await findIdentityTokens(userDataDir)
  const fromCookies = clientInfoFromCookies(cookies)
  const clientInfo = {
    deviceId,
    webId: hit?.tokens?.web_id != null ? String(hit.tokens.web_id) : '',
    teaUuid: hit?.tokens?.user_unique_id != null ? String(hit.tokens.user_unique_id) : '',
    ...(fromCookies.fingerprint ? { fingerprint: fromCookies.fingerprint } : {}),
  }
  return {
    profile,
    cookies,
    clientInfo,
    clientVersion: String(state?.doubao_version || state?.app_version || ''),
    identitySource: hit ? { aid: hit.aid, file: 'leveldb' } : null,
  }
}

/** 供调试：只报告客户端里能找到哪些标识 */
export async function describeDesktopIdentity(userDataDir) {
  const state = await readLocalState(userDataDir)
  const hit = await findIdentityTokens(userDataDir)
  return {
    lastUsed: state?.profile?.last_used || 'Default',
    deviceId: String(state?.aha?.device?.device_id ?? ''),
    tokens: hit ? hit.tokens : null,
    aid: hit?.aid ?? null,
  }
}
