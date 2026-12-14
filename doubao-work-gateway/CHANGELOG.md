# Changelog

## 1.0.0 — 2026-12-14

首个版本。

### 新增

- `gateway.mjs`：本地 OpenAI 兼容网关（`127.0.0.1:7865`）
  - `GET /health`、`GET /v1/models`、`POST /v1/chat/completions`、`POST /v1/responses`
  - Bearer / x-api-key 鉴权；key 来自 `DOUBAO_GATEWAY_KEY` 或同目录 `gateway.key`（首次自动生成）
  - 账号保管库（`lib/vault.mjs`）多账号轮转；可重试的失败自动换下一个账号
  - CLI：`serve / start / stop / status / login-desktop / login-cookie / accounts / logout / models / chat / verify / test / key`
- `desktop-lenient.mjs`：宽容版桌面客户端登录态读取。
  上游 `readClientIdentity` 的正则要求 `__tea_cache_tokens_*` 的 JSON 结尾紧跟非可打印字符，
  本机客户端写出的 leveldb 记录后面跟的是可打印字符 → `webId` 空 → `importDesktop` 抛错。
  这里对 `{...}` 做花括号配对、只认 `web_id` / `user_unique_id`，取 timestamp 最大的一条。
- 测试：`tests/gateway.test.mjs`（node:test）、`tests/test_gateway.py`（Python 包装，离线）。

### 修改（相对上游 lib）

- `lib/errors.mjs`：`upstreamError()` 加 `logPayload()`，`DOUBAO_LOG_PAYLOAD=<文件>` 时把上游错误体落盘。
- `lib/verify.mjs`：`writeCookies()` 修 cookie 注入 —— `expires` 从 Chrome 微秒转 Unix 秒；
  `domain` 加前导点（原来 `Network.setCookies` 被 Chrome 拒绝，验证窗口仍是未登录）。
