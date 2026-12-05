# today-magpie-bridge

把 **Today 桌面客户端**（Today CN，`todayai.cn`）的登录会话逆向复用成 OpenAI / Anthropic 兼容接口，做成 Magpie 插件：
桥随 Magpie 启动、随 Magpie 退出，供应商是 Magpie 原生供应商，在设置页里和其它供应商一样可改。

> Today 没有公开的模型 API。本项目通过分析客户端（Electron，`app.asar`）得到的接口与鉴权流程实现本地桥。

## 双供应商（WorkBuddy 同款）

一个插件导出两个 hook 函数，Magpie 里显示成两个独立供应商，各自登录、各自显示状态：

| 供应商 id | 名称 | 客户端 | API |
|---|---|---|---|
| `today` | Today (CN) | `C:\Program Files\Today CN`，数据 `%APPDATA%\Today CN` | `api.todayai.cn` |
| `today-global` | Today (Global) | `C:\Program Files\Today`，数据 `%APPDATA%\Today` | `api.today.ai` |

两个供应商共用一个本地桥（`127.0.0.1:18542`），请求带 `X-Today-Flavor: cn|global` 区分。
登录在 Magpie 里完成：点「登录」时读一次桌面端的会话令牌，换成 JWT 存进 Magpie 的
`plugin-auth.json`，之后**由 Magpie 自动续期**（JWT 只有 10 分钟，插件用 `refresh` 钩子
在到期前换新的）。**桌面客户端不需要一直开着**，关掉、退出甚至卸载都不影响；
只有令牌被服务端撤销时才需要回桌面端登录一次、再点「登录」。
```
magpie plugin login today
magpie plugin login today-global
```


### 登录与续期

```
magpie plugin login today          # 读一次桌面端 Today CN 的会话令牌 → 换 JWT → 存进 Magpie
magpie plugin login today-global   # 同上，国际版
```

- 存的 `access` 是真 JWT（CN 10 分钟 / Global 约 1 小时），`refresh` 是 32 字符长期令牌。
- Magpie 到期前调用插件的 `refresh` 钩子：CN 用 `GET /api/auth/token`，Global 用
  `POST /api/auth/oauth2/token`（Global 会轮换 refresh_token，插件把新的交回 Magpie）。
- 存的长期令牌被撤销时，插件的 `refresh` 会回退读一次桌面端凭据；都失败就需要重新登录。
- 桥收到请求时优先用请求头里的 `Authorization: Bearer <JWT>`，**完全不读桌面文件**；
  只有 curl 调试（没带 token）时才回退读凭据文件。

### 国际版的差异
- 凭据槽位格式相同（v10 + DPAPI + AES-GCM），但只有 `slot-a`。
- 刷新走 `POST https://auth.today.ai/api/auth/oauth2/token`（form：`grant_type=refresh_token&client_id=…&refresh_token=…&resource=https://api.today.ai`），返回 `access_token`。
  CN 走 `GET https://auth.todayai.cn/api/auth/token`。
- 国际版 `/v1/llm/models` 列 40 个模型（含 claude-*、gpt-*、grok-*）；当前账号是 `plan: free`，
  `PUT /v1/pricing/model-option` 对**所有**模型返回 403 `auth.forbidden`，所以无法切换模型。
  桥遇到该错误会降级：不切换，直接用账号当前在 Today 客户端里选中的模型回答（实测可用）。
  想在 ZCode 里换模型，请先在 Today 国际版客户端里切换。

## 架构

```
Agent (ZCode/OpenCode/…)
   │
   ▼
Magpie 网关 127.0.0.1:3425
   │  provider = today / today-global
   │  自定义供应商指向 http://127.0.0.1:18542/v1，带 X-Today-Flavor 头
   ▼
本桥 127.0.0.1:18542（本插件启动/看护）
   │
   ▼
api.todayai.cn（CN） / api.today.ai（Global）（各自复用客户端登录态）
```

## 逆向结论（2026-12-05，Today CN 1.29.0）

### 端点

| 用途 | 请求 |
|---|---|
| 登录态 → 短期 JWT | `GET https://auth.todayai.cn/api/auth/token`，`Authorization: Bearer <session token>`，`Origin: http://today-desktop.localhost`；返回 `{token}`，有效期 **10 分钟** |
| 模型目录 | `GET https://api.todayai.cn/v1/llm/models` → `{models:[{modelId}]}`（42 个） |
| 切换模型（账号级） | `PUT /v1/model-services/selection`，body `{"optionId":"model.<modelId>"}`（客户端真实用的接口）。不可用的模型回 404 `model_selection.option_unavailable`。旧的 `PUT /v1/pricing/model-option` 只有 Pro/管理员能用，免费账号一律 403 |
| 发消息 | `POST /v1/messages`，body `{"message":"…","clientMessageId":"<uuid>"}` → `202 {threadId}` |
| 取回复 | `GET /v1/messages?threadId=<id>` → `{data:[{role,content,isFinal,…}]}`，轮询到 `role=assistant && isFinal` |
| 套餐 | `GET /v1/pricing/status` → plan、有效期、用量 |
| 健康 | `GET /health`（公开）、`GET /v1/users/me`（需 Bearer） |

**没有** OpenAI 风格 `/v1/chat/completions`（404），也**没有** function calling —— 工具定义会被服务端忽略。这是纯聊天接口。

### 凭据存放（Electron safeStorage）

```
%APPDATA%\Today CN\Local State          → os_crypt.encrypted_key（DPAPI 保护 32B AES key）
%APPDATA%\Today CN\account-credentials.head    (v10 = nonce|tag|AES-GCM)
%APPDATA%\Today CN\account-credentials.slot-a  → {generation, record:{accessToken, refreshCredential, user}}
%APPDATA%\Today CN\account-credentials.slot-b  → 同上，双槽轮换
```

解密流程：DPAPI 解 `os_crypt.encrypted_key`（去掉 `DPAPI` 前缀）→ AES-256-GCM 解槽位。
`record.refreshCredential` 是 better-auth 会话令牌（32 字符），换 JWT 用。
`record.accessToken` 是当前 10 分钟 JWT。

**桥不保存任何凭据**，每次请求现读现解；客户端退出登录/重新登录后自动跟随。

### 模型授权（重要）

`GET /v1/llm/models` 列的是**平台支持的全部 42 个模型**，但每个账号实际只有部分授权：

- 有授权的模型：`PUT /v1/pricing/model-option` → **200**
- 无授权的模型：瞬间 **503 `pricing.store_unavailable`**（不是服务挂了，也不是限流）

本机账号 2026-12-05 实测：

- **国内版（CN）可选 11 个**：deepseek-v4.1-flash、glm-5.4、glm-5.3、glm-5.3-flash、
  qwen3.8-max、qwen3.8-flash、hy4、hy4-flash、kimi-k3.1-pro、kimi-k3.1-pro-highspeed、minimax-m4
- **国际版（Global，free 套餐）可选 4 个**（都是 1× 免费模型）：deepseek-v4.1-flash、
  glm-5.3-flash、qwen3.8-flash、gpt-6-luna
- 其余模型返回 404 `model_selection.option_unavailable`（套餐不含）。

> 该接口有**速率限制**：连续快速 PUT 会让正常模型也短暂返回 503，所以桥不做实时全量探测，
> 默认用实测白名单。要重新探测：`TODAY_PROBE_MODELS=1 node bridge.mjs`（每 1.5 秒一个，结果缓存 24 小时）。

### 已知限制

- 无工具调用（ZCode 里只能当问答模型）
- 模型选择是账号级全局的，改模型会影响 Today 客户端本身（桥内串行化）
- 回复靠轮询（~1 秒），不是真流式；流式请求一次吐完
- 历史消息压平成一段文本（Today 单条 message 接口）
- 每次回复 4–7 秒

## 安装

1. 保证 Today 桌面端已登录（`C:\Program Files\Today CN`）。
2. 本目录注册为 Magpie 插件：

```
magpie plugin add D:\study\项目\today-magpie-bridge
```

3. 确认桥在线：`curl http://127.0.0.1:18542/health`。
4. 加供应商（插件宿主启动桥后，Magpie 里）：

```
magpie provider add Today name=Today url=http://127.0.0.1:18542/v1 key=today-bridge models=deepseek-v4.1-flash,glm-5.4,glm-5.3,glm-5.3-flash,qwen3.8-max,qwen3.8-flash,hy4,hy4-flash,kimi-k3.1-pro,kimi-k3.1-pro-highspeed,minimax-m4
```

5. 同步到 ZCode：`magpie sync`，然后在 ZCode 里选 `today/…`。
6. 账号升级、授权模型变多后，重新探测：`TODAY_PROBE_MODELS=1 node bridge.mjs`，再
   `magpie provider set today models=<新列表>` + `magpie sync`。

## 手动运行（调试）

```
node bridge.mjs                       # 默认 18542，国内版
TODAY_FLAVOR=global node bridge.mjs   # 国际版（Today，未登录时 /health 报错）
TODAY_BRIDGE_PORT=18600 node bridge.mjs
```

## 环境变量

| 变量 | 作用 |
|---|---|
| `TODAY_BRIDGE_PORT` | 端口，默认 18542 |
| `TODAY_BRIDGE_HOST` | 监听地址，默认 127.0.0.1 |
| `TODAY_FLAVOR` | `cn`（默认）或 `global` |
| `TODAY_API` / `TODAY_AUTH` | 覆盖 API / 登录地址 |

## 卸载

```
magpie plugin rm D:\study\项目\today-magpie-bridge
magpie provider rm today
```

## 声明

仅供个人学习研究，复用自己账号的登录态。请遵守 Today 的服务条款；接口随时可能变化，本项目不保证可用性。
