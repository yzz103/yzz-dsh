/**
 * 离线回归（node:test）：不连真实上游、不需要豆包账号。
 * 运行：node --test tests/gateway.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { createServer, VERSION } from '../gateway.mjs'
import { findIdentityTokens } from '../desktop-lenient.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

async function withServer(t) {
  const server = createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

test('VERSION 是语义化版本号', () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/)
})

test('desktop-lenient 导出 findIdentityTokens', () => {
  assert.equal(typeof findIdentityTokens, 'function')
})

test('HTTP: GET /health → 200 ok（无需鉴权）', async (t) => {
  const base = await withServer(t)
  const res = await fetch(`${base}/health`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.name, 'doubao-work-gateway')
  assert.equal(body.version, VERSION)
  assert.ok(Array.isArray(body.accounts))
})

test('HTTP: 未知路径 → 404', async (t) => {
  const base = await withServer(t)
  const res = await fetch(`${base}/nope`)
  assert.equal(res.status, 404)
  const body = await res.json()
  assert.equal(body.error.code, 'not_found')
})

test('HTTP: /v1/models 无鉴权 → 401 invalid_api_key', async (t) => {
  const base = await withServer(t)
  const res = await fetch(`${base}/v1/models`)
  assert.equal(res.status, 401)
  const body = await res.json()
  assert.equal(body.error.code, 'invalid_api_key')
})

test('HTTP: POST /v1/chat/completions 无鉴权 → 401', async (t) => {
  const base = await withServer(t)
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(res.status, 401)
})

test('CLI: 未知命令退出码 2', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'gateway.mjs'), 'nope'], { encoding: 'utf8' })
  assert.equal(r.status, 2)
  assert.match(r.stdout ?? '', /未知命令/)
})
