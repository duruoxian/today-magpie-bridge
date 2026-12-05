# 交接文档 / HANDOFF

> 最后更新：2026-12-06 01:40
> 仓库：`D:\study\项目\today-magpie-bridge`（GitHub `duruoxian/today-magpie-bridge`，公开）
> 当前版本：`0.3.0`

## 一、项目是什么

把 **Today 桌面客户端**逆向成 Magpie 的两个供应商，让 ZCode / OpenCode 等客户端能直接调用 Today 的模型：

| 供应商 id | 显示名 | 客户端 | 数据目录 | API |
|---|---|---|---|---|
| `today` | Today CN | `C:\Program Files\Today CN` | `%APPDATA%\Today CN` | `api.todayai.cn` |
| `today-global` | Today Global | `C:\Program Files\Today` | `%APPDATA%\Today` | `api.today.ai` |

一个插件（`today-magpie-bridge`）导出两个 hook 函数，Magpie 里显示成两个独立供应商，各自登录、各自显示状态（和 WorkBuddy 插件同款做法）。

## 二、当前状态（2026-12-05 22:30 实测）

```
today-magpie-bridge 0.2.0（从 GitHub 安装）
  today         Today CN,     11 models, signed in as +86 131****0393
  today-global  Today Global,  4 models, signed in as djxs467176@gmail.com
```

- 桥：`http://127.0.0.1:18542`，`/health` 两个 flavor 都返回 `status: ok`。
- 两个桌面客户端都不需要常开：令牌存在 Magpie 的 `~/.config/magpie/plugin-auth.json`，由 Magpie 自动续期。
- ZCode 里同步了 15 个模型：`today/` 11 个、`today-global/` 4 个。
- 端到端实测通过：`today/glm-5.4`、`today/deepseek-v4.1-flash`、`today-global/gpt-6-luna` 均正常回复。
- 图标已修复：两个供应商显示 Today 的渐变方块 + 两个白点（data URI，commit `7c5da0f`）。
- 桌面上有一份教程 PDF：`D:\win_drx\Desktop\Today接入Magpie使用教程.pdf`（5 页，中文）。

## 三、目录与文件

```
D:\study\项目\today-magpie-bridge\
├── index.mjs              插件入口：导出 TodayCN / TodayGlobal 两个 hook
├── bridge.mjs             零依赖 Node 桥（127.0.0.1:18542）
├── icon.png               供应商图标（256×256，data URI 嵌入）
├── icon.svg               图标源文件
├── package.json           magpie 清单（name/icon/version 0.2.0）
├── src/
│   ├── credentials.mjs    DPAPI + AES-GCM 读桌面端凭据（只读）
│   ├── today-auth.mjs     登录换 JWT、续期（CN/Global 两种协议）
│   ├── sidecar.mjs        随 Magpie 启停桥 + 5 秒看护 + 版本校验
│   └── providers.mjs      常量（端口、供应商 id）
└── README.md              中英双语说明（中文在前）
```

Magpie 侧：

- 插件按 GitHub 地址安装：`magpie plugin add https://github.com/duruoxian/today-magpie-bridge`
- 插件运行数据/日志：`%USERPROFILE%\.config\magpie\today\`（`bridge.log` 在这里）
- 供应商记录：`%USERPROFILE%\.config\magpie\plugin-providers.json`
- 登录令牌：`%USERPROFILE%\.config\magpie\plugin-auth.json`

## 四、逆向出来的接口（关键）

### 鉴权

| 版本 | 方式 |
|---|---|
| CN | 会话令牌（32 字符）→ `GET https://auth.todayai.cn/api/auth/token`，`Authorization: Bearer <会话令牌>`，`Origin: http://today-desktop.localhost` → `{token}`（10 分钟 JWT） |
| Global | 刷新令牌（32 字符）→ `POST https://auth.today.ai/api/auth/oauth2/token`（form：`grant_type=refresh_token`、`client_id=Bh2VwEojzfuJw4kBGuLQf3wxGEoupUnx`、`refresh_token`、`resource=https://api.today.ai`）→ `{access_token, refresh_token, expires_in}`（会轮换 refresh_token） |

凭据文件解密链：`Local State` 的 `os_crypt.encrypted_key`（DPAPI，去掉 `DPAPI` 前缀）→ 32 字节 AES key → `account-credentials.head/.slot-a/.slot-b`（`v10` = `[3:15]` nonce + 尾部 16B tag，AES-256-GCM，无 AAD）。

### 模型与对话

| 用途 | 请求 |
|---|---|
| 模型目录 | `GET /v1/llm/models`（CN 42 个，Global 40 个） |
| **切换模型** | `PUT /v1/model-services/selection`，body `{"optionId":"model.<id>"}`；不可用 → `404 model_selection.option_unavailable` |
| 发消息 | `POST /v1/messages`，body `{"message":"…","clientMessageId":"<uuid>"}` → `202 {threadId}` |
| 取回复 | `GET /v1/messages?threadId=<id>`，轮询到 `role == assistant && isFinal` |
| 套餐 | `GET /v1/pricing/status` |
| 用户设置 | `GET/PATCH /v1/users/me/settings`（body 需要 `{"settings":{...}}` 包一层；`preferredModel` 可写但不是客户端切模型的路径） |

**重要**：`PUT /v1/pricing/model-option` 是 Pro/管理员接口，免费账号一律 403 `auth.forbidden`，不要用它判断模型是否可用。

### 可用模型（实测）

- **CN 11 个**：`deepseek-v4.1-flash`、`glm-5.4`、`glm-5.3`、`glm-5.3-flash`、`qwen3.8-max`、`qwen3.8-flash`、`hy4`、`hy4-flash`、`kimi-k3.1-pro`、`kimi-k3.1-pro-highspeed`、`minimax-m4`
- **Global 4 个**（free 套餐，都是 1× 免费）：`deepseek-v4.1-flash`、`glm-5.3-flash`、`qwen3.8-flash`、`gpt-6-luna`
- 其余模型返回 `model_selection.option_unavailable`。重新探测：`TODAY_PROBE_MODELS=1 node bridge.mjs`（400ms/个，缓存 24h）。

## 五、实现要点（改代码前先看）

1. **桥只认 Bearer JWT**：请求头 `Authorization: Bearer <JWT>` 优先，完全不读桌面文件；只有 curl 调试（无 token）才回退读凭据文件。JWT 由插件在 `loader` 的 `fetch` 里每次注入最新值。
2. **插件 `refresh` 钩子**：`refreshLead` 4 分钟，CN 用 GET 换 JWT，Global 用 POST oauth2；Global 轮换的 refresh_token 会交回 Magpie 保存。续期失败会回退读桌面凭据一次。
3. **模型条目必须带 `api: { id, url, npm }`**：Magpie 的插件供应商靠模型里的 `api.url` 找端点，缺了会报 `<provider> has no endpoint configured`。
4. **sidecar 版本校验**：`isOurBridge` 比对 `package.json` 版本和 `/health` 的 `version`，不一致就杀掉旧桥重启。否则插件重装后旧桥进程会被复用，新代码不生效。
5. **图标必须是 `https://` 或 `data:image/`**：`file:icon.svg` 不生效，会显示默认方块。
6. **桥日志**：`TODAY_BRIDGE_LOG`（sidecar 自动设成 `~/.config/magpie/today/bridge.log`），插件宿主会吞掉 stdout。
7. **额度卡**：`auth.usage` → `src/today-usage.mjs` 读 `GET /v1/pricing/status`；主窗口用 `usage.progress`
   （已用百分比）并参与路由，`breakdown.items` 每项作 `aside: true` 只展示。`plan` 取 `display.title`，
   `until` 取 `entitlementEndsAt`。字段契约见 Magpie `host.js` 的 `usageOf`。

## 六、常见问题（踩过的坑）

| 现象 | 处理 |
|---|---|
| 装完/更新插件后供应商行不出现或 0 模型 | 重启 Magpie，再 `magpie sync` |
| 调用报 `no endpoint configured` | Magpie 用了旧内存副本。完全退出 Magpie 再启动 |
| `401 Token expired` | 重新 `magpie plugin login today`（或 `today-global`） |
| `404 option_unavailable` | 模型不在账号套餐内，换第五节清单里的模型 |
| 回复很慢/超时 | 消息接口靠轮询，单次 4–7 秒；看桥日志 |
| 在 Magpie 切模型后客户端里的模型也变了 | 正常，模型选择是账号级的 |
| 工具调用 | **没有**。上游消息接口不暴露 tools，只能纯聊天 |

## 七、常用命令

```bash
magpie plugin list                          # 插件与两个供应商状态
magpie plugin login today                   # 登录/重登国内版
magpie plugin login today-global            # 登录/重登国际版
magpie sync                                 # 同步模型到 ZCode
curl http://127.0.0.1:18542/health          # 桥健康（CN）
curl "http://127.0.0.1:18542/health?flavor=global"
tail -f ~/.config/magpie/today/bridge.log   # 桥日志
magpie plugin rm  https://github.com/duruoxian/today-magpie-bridge
magpie plugin add https://github.com/duruoxian/today-magpie-bridge
```

更新插件后的标准顺序：**重装 → 重启 Magpie → `magpie sync` → 实测**。

## 八、下一步可以做什么

1. **工具通道**：Today 客户端本身有工具能力（安装包声明 51 个工具），但消息接口不暴露。若要让桥支持 ZCode 的工具调用，需要继续逆向它的工具/agent 通道（v3 conversations / live sessions）。
2. **多账号**：Magpie 支持同一供应商多账号（`--account`），当前实现是每个 realm 读一个桌面登录态；要多账号需要扩展登录方法。
3. **模型探测自动化**：目前用 `TODAY_PROBE_MODELS=1` 手动探测；可加一个定时任务，账号套餐变化后自动更新 `plugin-providers.json` 的 models 列表。
4. **Global 高级模型**：免费套餐用不了 Claude/GPT-6 Astra/Grok；如果账号升级，重新探测即可解锁。

## 九、换会话后的第一步

新会话先读这些：

1. 本文件 `HANDOFF.md`
2. `README.md`（中英双语，接口与限制）
3. 记忆：`today-magpie-bridge`（项目要点）、`magpie-internals`（Magpie 规则）、`freepi-cli-tool`（同款插件结构参考）

确认状态：

```bash
magpie plugin list | grep -A2 today
curl http://127.0.0.1:18542/health
```

如果桥不在，先 `magpie plugin list` 看插件是否 on，再必要时重启 Magpie。
