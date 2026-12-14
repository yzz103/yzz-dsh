#!/usr/bin/env node
/**
 * 豆包工作 · 本地 OpenAI 兼容网关（v1）
 *
 * 目标：让任何 OpenAI 兼容客户端（DSH 的 llm-pi-ai、codex、脚本…）通过
 * `http://127.0.0.1:<port>/v1` 直接使用本机豆包工作客户端的登录账号。
 * 能力全部来自 magpie-doubao-work-auth 仓库的 lib（已 vendored 在 ./lib），
 * 本文件只做三件事：账号管理（保管库）、HTTP 路由、多账号失败切换。
 *
 * 端点：
 *   GET  /health                  -> { ok, accounts, uptime, version }
 *   GET  /v1/models               -> OpenAI 模型列表（含豆包模型元数据）
 *   POST /v1/chat/completions     -> OpenAI Chat Completions（流式/非流式）
 *   POST /v1/responses            -> OpenAI Responses（经 lib/chat.mjs 内部转换）
 *
 * 鉴权：Authorization: Bearer <gateway key>（也可 x-api-key: <key>）。
 *  Key 来自环境变量 DOUBAO_GATEWAY_KEY，或同目录 gateway.key（首次自动生成）。
 *
 * 用法：node gateway.mjs <命令> [参数]
 *   serve [--port 7865]       前台运行网关（默认命令）
 *   start / stop / status     后台起 / 停 / 查状态（日志 logs/gateway.log）
 *   login-desktop [UserData]  从豆包工作客户端读登录态并入保管库（默认自动找路径）
 *   login-cookie [--stdin]    粘贴 Cookie 登录（文本从参数或 stdin 读）
 *   accounts                  列已导入账号
 *   logout <uid|--all>        移除账号
 *   models [--json]           列当前账号可用模型
 *   chat <model> <prompt...>  直接冒烟（不走 HTTP）
 *   verify [uid]              风控要求人工验证时：用账号 Cookie 开一个浏览器窗口（豆包聊天页）
 *   test                      走 HTTP 冒烟：/health + /v1/models + 一次非流式 chat
 *   key                       打印网关 key
 */
import http from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { randomBytes } from 'node:crypto'
import { openSync, closeSync, existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, chmodSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

import { DesktopSession, userDataDirCandidates, BASE } from './lib/session.mjs'
import { chat } from './lib/chat.mjs'
import { listAccounts, saveAccount, removeAccount } from './lib/vault.mjs'
import { cookiesFromHeader, clientInfoFromCookies } from './lib/cookie-import.mjs'
import { importDesktopLenient } from './desktop-lenient.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const KEY_FILE = join(HERE, 'gateway.key')
const PID_FILE = join(HERE, 'gateway.pid')
const LOG_DIR = join(HERE, 'logs')
const LOG_FILE = join(LOG_DIR, 'gateway.log')
export const VERSION = '1.0.0'
const DEFAULT_PORT = Number(process.env.DOUBAO_GATEWAY_PORT) || 7865
const HOST = '127.0.0.1'

// ───────────────────────────── 日志 ─────────────────────────────
function log(...args) {
  const ts = new Date().toISOString().slice(0, 19).replace('T', ' ')
  console.log(`[${ts}]`, ...args)
}

// ───────────────────────────── key ──────────────────────────────
function ensureKey() {
  if (process.env.DOUBAO_GATEWAY_KEY) return process.env.DOUBAO_GATEWAY_KEY
  try {
    const existing = readFileSync(KEY_FILE, 'utf8').trim()
    if (existing) return existing
  } catch { /* 还没有 */ }
  const key = 'dbwg-' + randomBytes(24).toString('hex')
  writeFileSync(KEY_FILE, key + '\n', { mode: 0o600 })
  try { chmodSync(KEY_FILE, 0o600) } catch { /* Windows 忽略 */ }
  return key
}
let KEY = ''

function tokenOk(token) {
  if (!KEY || !token) return false
  const a = Buffer.from(String(token))
  const b = Buffer.from(KEY)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function authorized(req) {
  const header = req.headers['authorization'] || ''
  const m = /^Bearer\s+(.+)$/i.exec(header)
  if (m && tokenOk(m[1].trim())) return true
  if (req.headers['x-api-key'] && tokenOk(String(req.headers['x-api-key']).trim())) return true
  return false
}

// ─────────────────────────── 账号会话 ───────────────────────────
/** uid -> DesktopSession（懒加载，按保管库账号表同步） */
const sessions = new Map()
let rrCursor = 0

async function syncAccounts() {
  const list = (await listAccounts()).map((a) => ({ ...a, uid: String(a.uid) }))
  const alive = new Set(list.map((a) => a.uid))
  for (const uid of [...sessions.keys()]) if (!alive.has(uid)) sessions.delete(uid)
  for (const a of list) {
    if (!sessions.has(a.uid)) sessions.set(a.uid, new DesktopSession({ uid: a.uid }))
  }
  return list
}

function ordered(list) {
  if (list.length <= 1) return list
  const start = rrCursor++ % list.length
  return [...list.slice(start), ...list.slice(0, start)]
}

// ─────────────────────────── HTTP 工具 ───────────────────────────
function sendJson(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

function sendText(res, status, text, headers) {
  const body = Buffer.from(text || '', 'utf8')
  const h = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  if (headers) {
    const ct = headers.get?.('content-type')
    if (ct) h['content-type'] = ct
    for (const name of ['x-magpie-sign-in', 'x-magpie-refused']) {
      const v = headers.get?.(name)
      if (v) h[name] = v
    }
  }
  h['content-length'] = body.length
  res.writeHead(status, h)
  res.end(body)
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) { reject(new Error('请求体超过 64MB 上限')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function relayResponse(res, upstream) {
  const headers = {
    'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
    'cache-control': upstream.headers.get('cache-control') || 'no-cache',
    'x-doubao-gateway': '1',
  }
  for (const name of ['x-magpie-sign-in', 'x-magpie-refused']) {
    const v = upstream.headers.get(name)
    if (v) headers[name] = v
  }
  res.writeHead(upstream.status, headers)
  if (!upstream.body) { res.end(); return }
  const reader = upstream.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!res.write(value)) await once(res, 'drain')
    }
  } catch (error) {
    // 客户端断开 / 上游中断：直接收尾
    if (!res.writableEnded) res.end()
    return
  }
  if (!res.writableEnded) res.end()
}

const RETRYABLE = new Set([401, 402, 403, 404, 408, 429])

// ───────────────────────── 路由实现 ─────────────────────────
async function handleModels(res, signal) {
  const accounts = await syncAccounts()
  if (!accounts.length) {
    return sendJson(res, 503, { error: { message: '没有已登录的豆包账号。先运行: node gateway.mjs login-desktop', type: 'no_account', code: 'no_account' } })
  }
  const merged = new Map()
  const errors = []
  for (const a of accounts) {
    try {
      const catalog = await sessions.get(a.uid).models(signal)
      for (const [id, m] of catalog) if (!merged.has(id)) merged.set(id, m)
    } catch (error) {
      errors.push(`${a.uid}: ${error?.message ?? error}`)
    }
  }
  if (!merged.size) {
    return sendJson(res, 502, { error: { message: '拉取模型列表失败：' + errors.join(' | '), type: 'upstream_error', code: 'upstream_error' } })
  }
  const created = Math.floor(Date.now() / 1000)
  const data = [...merged].map(([id, m]) => ({
    id,
    object: 'model',
    created,
    owned_by: 'doubao-work',
    name: m.name,
    context_length: m.context ?? null,
    levels: m.levels ? Object.keys(m.levels) : [],
    default_effort: m.defaultEffort ?? null,
    rate: m.rateText ?? null,
    free: Boolean(m.free),
  }))
  sendJson(res, 200, { object: 'list', data })
}

async function handleChat(req, res, bodyText, pathname, isResponses) {
  const ac = new AbortController()
  res.on('close', () => { if (!res.writableEnded) ac.abort() })

  const accounts = ordered(await syncAccounts())
  if (!accounts.length) {
    return sendJson(res, 503, { error: { message: '没有已登录的豆包账号。先运行: node gateway.mjs login-desktop', type: 'no_account', code: 'no_account' } })
  }
  const attempts = []
  let lastStatus = 502
  let lastPayload = null

  for (const a of accounts) {
    const session = sessions.get(a.uid)
    const started = Date.now()
    try {
      const url = new URL(pathname, BASE) // pathname 形如 /v1/chat/completions（chat() 只看后缀）
      const request = new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: bodyText,
        signal: ac.signal,
      })
      const upstream = await chat(session, request)
      const ms = Date.now() - started
      if (upstream.status < 400) {
        log(`chat ok uid=${a.uid} ${pathname} status=${upstream.status} ${ms}ms`)
        return relayResponse(res, upstream)
      }
      // 取错误正文（可能是 JSON 错误或上游错误）
      const text = await upstream.text()
      attempts.push({ uid: a.uid, status: upstream.status, ms })
      lastStatus = upstream.status
      lastPayload = text
      log(`chat fail uid=${a.uid} ${pathname} status=${upstream.status} ${ms}ms ${text.slice(0, 200)}`)
      const retryable = RETRYABLE.has(upstream.status) || upstream.status >= 500
      if (!retryable || accounts.length === 1) {
        return sendText(res, upstream.status, text, upstream.headers)
      }
      // 否则换下一个账号再试
    } catch (error) {
      attempts.push({ uid: a.uid, error: error?.message ?? String(error) })
      lastStatus = error?.status && Number.isInteger(error.status) ? error.status : 502
      lastPayload = JSON.stringify({ error: { message: error?.message ?? String(error), type: error?.code ?? 'gateway_error', code: error?.code ?? 'gateway_error' } })
      log(`chat throw uid=${a.uid} ${pathname} ${error?.message ?? error}`)
    }
  }
  // 全部失败
  sendText(res, lastStatus || 502, lastPayload || '{}', null)
}

// ───────────────────────── HTTP server ─────────────────────────
export function createServer() {
  const startedAt = Date.now()
  return http.createServer(async (req, res) => {
    let url
    try { url = new URL(req.url, `http://${HOST}`) } catch { return sendJson(res, 400, { error: { message: 'bad url' } }) }
    try {
      if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
        let accounts = []
        try { accounts = (await listAccounts()).map((a) => ({ uid: a.uid, name: a.name, profile: a.profile, savedAt: a.savedAt })) } catch { /* 没库 */ }
        return sendJson(res, 200, {
          ok: true, name: 'doubao-work-gateway', version: VERSION, pid: process.pid,
          uptime_s: Math.round((Date.now() - startedAt) / 1000), accounts,
        })
      }
      if (!url.pathname.startsWith('/v1/') && url.pathname !== '/models') {
        return sendJson(res, 404, { error: { message: `未知路径 ${url.pathname}`, type: 'not_found', code: 'not_found' } })
      }
      if (!authorized(req)) {
        return sendJson(res, 401, { error: { message: '网关 key 无效。请求头需要 Authorization: Bearer <gateway key>。', type: 'invalid_api_key', code: 'invalid_api_key' } })
      }

      if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
        const ac = new AbortController()
        res.on('close', () => { if (!res.writableEnded) ac.abort() })
        return await handleModels(res, ac.signal)
      }
      if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/v1/responses' || url.pathname === '/chat/completions' || url.pathname === '/responses')) {
        const bodyText = await readBody(req)
        // 统一转成豆包 lib 认得的绝对地址后缀（chat() 用 endsWith('/responses') 判断协议）
        const pathname = url.pathname.endsWith('responses') ? '/v1/responses' : '/v1/chat/completions'
        return await handleChat(req, res, bodyText, pathname, url.pathname.endsWith('responses'))
      }
      return sendJson(res, 404, { error: { message: `未知接口 ${req.method} ${url.pathname}`, type: 'not_found', code: 'not_found' } })
    } catch (error) {
      log('server error', error?.stack ?? error)
      if (!res.headersSent) sendJson(res, 500, { error: { message: String(error?.message ?? error), type: 'gateway_error', code: 'gateway_error' } })
      else if (!res.writableEnded) res.end()
    }
  })
}

async function autoImportDesktopIfEmpty() {
  try {
    const list = await listAccounts()
    if (list.length) return
    log('保管库为空，尝试从豆包工作客户端自动导入登录态…')
    const dirs = userDataDirCandidates()
    for (const dir of dirs) {
      if (!existsSync(dir)) continue
      try {
        const local = await importDesktopLenient(dir)
        const session = new DesktopSession(
          { profile: local.profile, cookieSnapshot: local.cookies, clientInfo: local.clientInfo, bot: '' },
          { importer: async () => local },
        )
        await session.ready()
        await saveAccount({
          uid: session.uid, name: session.name, profile: local.profile, userDataDir: dir,
          clientInfo: session.clientInfo, clientVersion: session.clientVersion, bot: session.bot,
          cookies: [...session.jar.cookies.values()],
        })
        log(`自动导入成功: uid=${session.uid} name=${session.name} (${dir})`)
        return
      } catch (error) {
        log(`自动导入失败 ${dir}: ${error?.message ?? error}`)
      }
    }
  } catch (error) {
    log('autoImport error', error?.message ?? error)
  }
}

export async function serve(port = DEFAULT_PORT) {
  KEY = ensureKey()
  const server = createServer()
  await autoImportDesktopIfEmpty()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, HOST, resolve)
  })
  writeFileSync(PID_FILE, String(process.pid))
  log(`豆包工作网关 v${VERSION} 已监听 http://${HOST}:${port}/v1  (key 文件 ${KEY_FILE})`)
  const shutdown = () => { try { unlinkSync(PID_FILE) } catch { /* */ } process.exit(0) }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

// ───────────────────────── CLI 子命令 ─────────────────────────
async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

function firstExistingUserDataDir() {
  for (const dir of userDataDirCandidates()) if (existsSync(dir)) return dir
  return undefined
}

async function cmdLoginDesktop(args) {
  const dir = args[0] && !args[0].startsWith('--') ? args[0] : firstExistingUserDataDir()
  if (!dir) throw new Error('找不到豆包工作客户端的 User Data 目录，请把路径作为参数传入。')
  const local = await importDesktopLenient(dir)
  log(`读到客户端配置 ${local.profile}：cookies=${local.cookies.length} 标识=${JSON.stringify(local.clientInfo)}`)
  const session = new DesktopSession(
    { profile: local.profile, cookieSnapshot: local.cookies, clientInfo: local.clientInfo, bot: '' },
    { importer: async () => local },
  )
  await session.ready()
  await saveAccount({
    uid: session.uid, name: session.name, profile: local.profile, userDataDir: dir,
    clientInfo: session.clientInfo, clientVersion: session.clientVersion, bot: session.bot,
    cookies: [...session.jar.cookies.values()],
  })
  log(`已保存账号: uid=${session.uid} name=${session.name} bot=${session.bot}`)
}

async function cmdLoginCookie(args) {
  let text
  if (args[0] && args[0] !== '--stdin' && args[0] !== '-') text = args[0]
  else text = await readStdin()
  if (!text || !text.trim()) throw new Error('没有收到 Cookie 文本（参数或 stdin）。')
  const cookies = cookiesFromHeader(text)
  const clientInfo = clientInfoFromCookies(cookies)
  const session = new DesktopSession(
    { profile: 'pasted', cookieSnapshot: cookies, clientInfo, bot: '' },
    { importer: async () => ({ profile: 'pasted', cookies, clientInfo, clientVersion: '' }) },
  )
  await session.ready()
  await saveAccount({
    uid: session.uid, name: session.name, profile: 'pasted',
    clientInfo: session.clientInfo, clientVersion: session.clientVersion, bot: session.bot,
    cookies: [...session.jar.cookies.values()],
  })
  log(`已保存账号: uid=${session.uid} name=${session.name}`)
}

async function cmdAccounts() {
  const list = await listAccounts()
  if (!list.length) { console.log('（保管库里还没有账号）'); return }
  for (const a of list) console.log(`${a.uid}  ${a.name ?? ''}  profile=${a.profile ?? ''}  savedAt=${a.savedAt ?? ''}  cookies=${a.cookieCount ?? ''}`)
}

async function cmdModels(args) {
  const list = await listAccounts()
  if (!list.length) throw new Error('没有账号。先 login-desktop 或 login-cookie。')
  const session = new DesktopSession({ uid: String(list[0].uid) })
  const catalog = await session.models(undefined, true)
  if (args.includes('--json')) { console.log(JSON.stringify([...catalog.values()], null, 2)); return }
  for (const m of catalog.values()) {
    console.log(`${m.id.padEnd(28)} ${String(m.name).padEnd(20)} ctx=${m.context ?? '?'}  levels=${Object.keys(m.levels ?? {}).join('/')}  ${m.rateText ?? ''}`)
  }
}

async function cmdChat(args) {
  const model = args[0]
  const prompt = args.slice(1).join(' ') || '你好，只回复两个字：在的'
  if (!model) throw new Error('用法: node gateway.mjs chat <model> <prompt...>')
  const list = await listAccounts()
  if (!list.length) throw new Error('没有账号。')
  const session = new DesktopSession({ uid: String(list[0].uid) })
  const request = new Request(new URL('/v1/chat/completions', BASE), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], stream: false }),
  })
  const res = await chat(session, request)
  const text = await res.text()
  console.log('HTTP', res.status)
  console.log(text.slice(0, 4000))
  if (res.status >= 400) process.exitCode = 1
}

async function cmdVerify(args) {
  // 风控（captcha_required）时豆包要的是真人在网页上做一次操作。
  // 这里用本账号保管库里的 Cookie 开一个独立的调试浏览器窗口停在聊天页，
  // 用户在那个窗口里手动发一句话、看到正常回复，验证就过了。
  // 自动探测放行不可靠（/alice/user/launch 在被拦时仍会 200，上游 lib 的
  // probeChallenge 因此会误清冷却），所以这里只负责开窗，不自动轮询。
  const list = await listAccounts()
  if (!list.length) throw new Error('没有账号。先跑 node gateway.mjs login-desktop')
  const uid = args[0] || String(list[0].uid)
  const session = new DesktopSession({ uid })
  await session.ready()
  const { openVerifyWindow } = await import('./lib/verify.mjs')
  const r = await openVerifyWindow(session, { userInitiated: true })
  if (!r.opened) throw new Error(`没能打开验证窗口：${r.reason || '未知原因'}`)
  console.log('已用本账号 Cookie 打开 https://www.doubao.com/chat/ （独立调试浏览器窗口）。')
  console.log('请在窗口里手动发一句话（比如“你好”），等到它正常回复。')
  console.log('然后回来重试：node gateway.mjs chat <model> "你好"   或   node gateway.mjs test')
}

async function cmdLogout(args) {
  if (!args[0] || args[0] === '--all') {
    const list = await listAccounts()
    for (const a of list) await removeAccount(String(a.uid))
    console.log(`已移除 ${list.length} 个账号`)
    return
  }
  await removeAccount(String(args[0]))
  console.log('已移除', args[0])
}

function readPid() {
  try { const pid = Number(readFileSync(PID_FILE, 'utf8').trim()); return Number.isFinite(pid) && pid > 0 ? pid : null } catch { return null }
}

async function httpJson(url, opts) {
  const res = await fetch(url, opts)
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch { json = null }
  return { status: res.status, json, text }
}

async function cmdStatus(port) {
  try {
    const r = await httpJson(`http://${HOST}:${port}/health`)
    console.log(JSON.stringify(r.json ?? r.text, null, 2))
    return true
  } catch (error) {
    console.log(`网关卡未运行（${HOST}:${port} 连不上）：${error.message ?? error}`)
    return false
  }
}

async function cmdTest(port) {
  KEY = ensureKey()
  const base = `http://${HOST}:${port}`
  const health = await httpJson(`${base}/health`)
  console.log('health:', health.status, health.text.slice(0, 300))
  if (health.status !== 200) throw new Error('健康检查失败，网关没起或端口不对。')
  const models = await httpJson(`${base}/v1/models`, { headers: { authorization: `Bearer ${KEY}` } })
  console.log('models:', models.status, 'count=', models.json?.data?.length)
  if (models.status !== 200) throw new Error('拉模型列表失败: ' + models.text.slice(0, 300))
  for (const m of (models.json.data || []).slice(0, 40)) console.log('  -', m.id, '|', m.name, '| ctx', m.context_length, '| levels', (m.levels || []).join('/'))
  const model = process.env.DOUBAO_TEST_MODEL || (models.json.data.find((m) => m.id === 'deepseek-v4-1-flash')?.id ?? models.json.data[0].id)
  console.log('→ 非流式 chat 冒烟, model =', model)
  const t0 = Date.now()
  const body = JSON.stringify({ model, messages: [{ role: 'user', content: '用一句话说明你是谁。' }], stream: false })
  const r = await httpJson(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body })
  console.log('chat status:', r.status, `${Date.now() - t0}ms`)
  console.log(JSON.stringify(r.json ?? r.text, null, 1).slice(0, 2000))
  // 流式冒烟
  console.log('→ 流式 chat 冒烟')
  const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: [{ role: 'user', content: '数到五。' }], stream: true }) })
  console.log('stream status:', res.status, 'content-type:', res.headers.get('content-type'))
  let chunks = 0, sample = ''
  for await (const c of res.body) { chunks++; if (sample.length < 600) sample += Buffer.from(c).toString('utf8') }
  console.log('chunks:', chunks, 'sample:', JSON.stringify(sample.slice(0, 500)))
  if (r.status !== 200 || res.status !== 200) process.exitCode = 1
}

async function cmdStart(port) {
  KEY = ensureKey()
  const existing = await cmdStatus(port)
  if (existing) { console.log('已在运行，不重复启动。'); return }
  mkdirSync(LOG_DIR, { recursive: true })
  const out = openSync(LOG_FILE, 'a')
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'serve', '--port', String(port)], {
    detached: true, stdio: ['ignore', out, out], windowsHide: true,
  })
  child.unref()
  closeSync(out)
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500))
    try {
      const r = await httpJson(`http://${HOST}:${port}/health`)
      if (r.status === 200) { console.log('网关已启动 pid=' + child.pid + '  http://' + HOST + ':' + port + '/v1'); return }
    } catch { /* 还没起来 */ }
  }
  throw new Error('启动超时，详见 ' + LOG_FILE)
}

async function cmdStop() {
  const pid = readPid()
  if (!pid) { console.log('没有 gateway.pid，网关可能没在运行。'); return }
  try { process.kill(pid); console.log('已停止 pid', pid) } catch (error) { console.log('停止失败（可能已退出）:', error.message) }
  try { unlinkSync(PID_FILE) } catch { /* */ }
}

// ───────────────────────── entry ─────────────────────────
async function main() {
  const argv = process.argv.slice(2)
  const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'serve'
  const rest = argv.slice(cmd === argv[0] && argv[0] && !argv[0].startsWith('-') ? 1 : 0)
  const portArgIdx = rest.indexOf('--port')
  const port = portArgIdx >= 0 ? Number(rest[portArgIdx + 1]) : DEFAULT_PORT
  const args = rest.filter((a, i) => !a.startsWith('--') && !(portArgIdx >= 0 && i === portArgIdx + 1))

  switch (cmd) {
    case 'serve': await serve(port); break
    case 'start': await cmdStart(port); break
    case 'stop': await cmdStop(); break
    case 'status': await cmdStatus(port); break
    case 'login-desktop': await cmdLoginDesktop(args); break
    case 'login-cookie': await cmdLoginCookie(args); break
    case 'accounts': await cmdAccounts(); break
    case 'models': await cmdModels(args); break
    case 'chat': await cmdChat(args); break
    case 'verify': await cmdVerify(args); break
    case 'logout': await cmdLogout(args); break
    case 'test': await cmdTest(port); break
    case 'key': console.log(ensureKey()); break
    default:
      console.log('未知命令：' + cmd)
      console.log('用法: node gateway.mjs [serve|start|stop|status|login-desktop|login-cookie|accounts|logout|models|chat|verify|test|key]')
      process.exitCode = 2
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error('错误：', error?.message ?? error)
    if (process.env.DOUBAO_GATEWAY_DEBUG) console.error(error?.stack)
    process.exitCode = 1
  })
}
