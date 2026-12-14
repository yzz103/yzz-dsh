# doubao-work-gateway

把本机「豆包工作」（Doubao Work）客户端登录的账号，变成一个本地 **OpenAI 兼容网关**：
`http://127.0.0.1:7865/v1`。任何 OpenAI 兼容客户端（如 DSH 的 `llm-pi-ai` → `openai-completions`
provider、codex、脚本）都能直接调用豆包工作菜单里的全部模型（DeepSeek / Kimi / GLM / Qwen / 豆包 …），
带推理档位、流式输出与文本信封形式的工具调用。

- **零依赖**：Node.js ≥ 20，不用 `npm install`（只用内置模块）
- **登录态**：从本机豆包客户端读（Chromium Cookie + DPAPI 解密），或粘贴 Cookie；保管库加密存储
- **多账号**：保管库可放多个账号，按轮转选号；遇到可重试的失败自动换下一个
- **能力来源**：`lib/` vendored 自 [miaocell/magpie-doubao-work-auth](https://github.com/miaocell/magpie-doubao-work-auth)（MIT）。
  本仓库新增 `gateway.mjs` 与 `desktop-lenient.mjs`，并对 `lib/` 做了两处小修改（见「与上游的差异」）。

## 目录

```
gateway.mjs           网关本体：HTTP 路由 / 账号保管库 / 轮转 / CLI
desktop-lenient.mjs   宽容版「从豆包桌面客户端读登录态」（宽松扫 __tea_cache_tokens_*）
lib/                  vendored 自 miaocell/magpie-doubao-work-auth（MIT）
LICENSE  NOTICE.md    上游许可与声明
tests/                离线单测（Node + Python 包装）
```

## 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | `{ ok, name, version, pid, uptime_s, accounts[] }`（不需要鉴权） |
| GET | `/v1/models` | OpenAI 模型列表；每个模型带 `name` / `context_length` / `levels` / `default_effort` / `rate` / `free` |
| POST | `/v1/chat/completions` | OpenAI Chat Completions，支持 `stream: true` 与 `tools` |
| POST | `/v1/responses` | OpenAI Responses API（内部转换为豆包协议） |

鉴权：`Authorization: Bearer <key>` 或 `x-api-key: <key>`。
key 取自环境变量 `DOUBAO_GATEWAY_KEY`，否则读/生成同目录的 `gateway.key`（`node gateway.mjs key` 可打印）。

## CLI

```
node gateway.mjs [命令]

serve [--port 7865]        前台运行网关（默认命令）
start / stop / status      后台起 / 停 / 查状态（日志 logs/gateway.log）
login-desktop [UserData]   从豆包工作客户端读登录态并入保管库（默认自动找路径）
login-cookie [--stdin]     粘贴 Cookie 登录（cookie 字符串从参数或 stdin 读）
accounts                   列已导入账号
logout <uid|--all>         移除账号
models [--json]            列当前账号可用模型
chat <model> <prompt...>   直接冒烟（不走 HTTP）
verify [uid]               风控要求人工验证时：用账号 Cookie 开一个浏览器窗口（豆包聊天页）
test                       走 HTTP 冒烟：/health + /v1/models + 一次非流式 chat
key                        打印网关 key
```

## 快速开始

1. 电脑上装有豆包工作客户端并已登录（或有一个可用的 Cookie 串）。
2. 导入账号：

   ```bash
   node gateway.mjs login-desktop
   # 或
   echo "<Cookie: ...>" | node gateway.mjs login-cookie --stdin
   ```

3. 启动：

   ```bash
   node gateway.mjs start      # 后台，日志 logs/gateway.log
   node gateway.mjs status
   node gateway.mjs test       # 走一遍 HTTP 冒烟
   ```

4. 客户端填：`baseURL = http://127.0.0.1:7865/v1`，`apiKey = node gateway.mjs key` 的输出。

### DSH（`llm-pi-ai`）配置示例

在 profile 的 `cordis.patch.yml` → `llm-pi-ai.config.providers` 下追加：

```yaml
doubao:
  apiKeyEnv: DOUBAO_GATEWAY_KEY
  api: openai-completions
  baseURL: http://127.0.0.1:7865/v1
  compat:
    supportsReasoningEffort: true
  models:
    - id: deepseek-v4-1-flash
      name: 豆包-DeepSeek V4.1 Flash
      contextWindow: 300000
      input: [text]
      reasoningEfforts:
        off: null
        minimal: low
        low: low
        medium: medium
        high: high
        xhigh: xhigh
        max: max
```

模型 id、上下文窗口、可选档位以 `node gateway.mjs models` / `GET /v1/models` 的实际输出为准
（`levels` 是上游给的档位名，`default_effort` 是默认档）。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `DOUBAO_GATEWAY_PORT` | `7865` | 监听端口（固定绑 `127.0.0.1`） |
| `DOUBAO_GATEWAY_KEY` | 同目录 `gateway.key` | 网关鉴权 key；不给则读/自动生成 key 文件 |
| `DOUBAO_WORK_VAULT` | `%LOCALAPPDATA%\magpie-doubao-work-auth\vault`（Windows）<br>`$XDG_CONFIG_HOME/magpie-doubao-work-auth/vault` | 账号保管库目录（DPAPI / AES-GCM 加密） |
| `DOUBAO_WORK_CACHE` | `%LOCALAPPDATA%\magpie-doubao-work-auth` | lib 的数据根（contexts / conversations） |
| `DOUBAO_LOG_PAYLOAD` | 不设 | 设成一个文件路径后，把上游原始错误 JSON 落盘（每行 ≤ 4000 字符），排查用 |
| `DOUBAO_GATEWAY_DEBUG` | 不设 | 出错时打印堆栈 |
| `DOUBAO_TEST_MODEL` | `deepseek-v4-1-flash` | `test` 子命令用的模型 |

## 风控 / 人工验证

聊天返回 `403 captcha_required`（或要求人工验证）时：

```bash
node gateway.mjs verify
```

它会起一个带 CDP 调试端口的浏览器窗口、把账号 Cookie 灌进去并打开 `https://www.doubao.com/chat/`；
在窗口里发一句话即可解除。之后再 `node gateway.mjs test` 确认恢复。

## 与上游的差异

`lib/` 与上游（commit `2204b50562afa9da754c6bacb9eb28fbc279f523`）只差两个文件：

1. `lib/errors.mjs` — `upstreamError()` 里加 `logPayload()`：设 `DOUBAO_LOG_PAYLOAD` 时把上游错误体落盘。
2. `lib/verify.mjs` — `writeCookies()` 修两处 cookie 注入：
   `expires` 是 Chrome 微秒时间戳 → `/ 1e6 - 11644473600` 转 Unix 秒；`domain` 加前导点
   （`Network.setCookies` 原样传会被 Chrome 拒掉，窗口仍是未登录）。

新增文件：`gateway.mjs`、`desktop-lenient.mjs`。
其余 `lib/` 文件与上游一致；未使用上游的插件入口 `index.mjs`、图标与名称。

## 实测（2026-12-14，Windows 11 / Node 24）

- `login-desktop` 成功。上游 `readClientIdentity` 在本机客户端 leveldb 上正则匹配不到 →
  `desktop-lenient.mjs` 宽松扫 `__tea_cache_tokens_*` 兜住（`web_id` / `user_unique_id`）。
- 模型 18 个，上下文 300000（`seed-2-2-preview` 256000）。
- **同账号串行**：lib 的 `session.exclusive` 对同一账号排队。一条 DSH 用户消息会并发触发 3 个请求
  （主线 + 自动起标题等辅助），主线可能排到第 3 个：实测总 18.3 s，其中 8.4 s 是排队，
  `upstreamFirstDelta` 在 18.3 s。单请求小 prompt 4–6 s。
- `cached_tokens` 是 lib 自己算的（`promptTokens - 本轮发送字符数`，上游不回传缓存字段）：
  会话第一轮为 0；第二轮实测 `15513 / 23755 = 65%`。
- 工具调用：`tools` 经 `lib/chat.mjs` 转成豆包文本信封，流里能收到 `tool_calls`。

## 已知限制

- 豆包工作没有原生 function calling，工具调用靠文本信封，稳定性不如原生。
- 单账号严格串行；多账号时 `ordered()` 轮转 + 只有可重试的 HTTP 状态
  （401/402/403/404/408/429/5xx）才会换下一个账号。
- `cached_tokens` 是估算，不是上游真实指标。
- 个人自用工具；上游 `lib` 变更可能让它失效。

## 许可

MIT，见 [LICENSE](LICENSE)。`lib/`、`LICENSE`、`NOTICE.md` 来自
[miaocell/magpie-doubao-work-auth](https://github.com/miaocell/magpie-doubao-work-auth)（MIT）；
其 `NOTICE.md` 说明的项目标识（图标、插件名等）不在 MIT 授权内，本仓库未使用。
