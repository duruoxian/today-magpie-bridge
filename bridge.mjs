// Today（todayai.cn / today.ai）客户端本地桥
//
// Today 没有公开的模型 API。这个桥把桌面客户端已经登录的账号会话复用成
// OpenAI / Anthropic 兼容接口，供 Magpie 代理使用。逆向结论见 README。
//
//   Agent ─► Magpie ─► 本桥 127.0.0.1:18542 ─► api.todayai.cn
//
// 凭据不复制、不落盘：每次请求前从 Today 的凭据槽位读取并现场解密（DPAPI），
// 再用会话令牌换 10 分钟有效的 JWT，过期自动续。客户端重新登录后自动跟随。

import { createServer } from "node:http";
import { createDecipheriv } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const VERSION = "0.2.0";
const HOST = process.env.TODAY_BRIDGE_HOST || "127.0.0.1";
const PORT = Number(process.env.TODAY_BRIDGE_PORT || 18542);
const API = process.env.TODAY_API || "https://api.todayai.cn";
const AUTH = process.env.TODAY_AUTH || "https://auth.todayai.cn";
const ORIGIN = "http://today-desktop.localhost";
const DEFAULT_FLAVOR = process.env.TODAY_FLAVOR || "cn"; // cn | global
// 切换模型走 PUT /v1/model-services/selection {optionId:"model.<id>"}（客户端真实用的接口，
// 免费账号也能在 1× 模型之间切）。不可用的模型回 404 model_selection.option_unavailable。
// 2026-12-05 实测：
//   国内版 42 个里可选 11 个；国际版 40 个里可选 4 个（都是 1× 免费模型）。
export const DEFAULT_MODELS = {
  cn: [
    "deepseek-v4.1-flash",
    "glm-5.4",
    "glm-5.3",
    "glm-5.3-flash",
    "qwen3.8-max",
    "qwen3.8-flash",
    "hy4",
    "hy4-flash",
    "kimi-k3.1-pro",
    "kimi-k3.1-pro-highspeed",
    "minimax-m4",
  ],
  global: [
    "deepseek-v4.1-flash",
    "glm-5.3-flash",
    "qwen3.8-flash",
    "gpt-6-luna",
  ],
};

const defaultsFor = (flavor) => DEFAULT_MODELS[flavor === FLAVORS.global ? "global" : "cn"];

// 两套安装：Today CN（国内）与 Today（国际）。数据目录与默认模型接口不同。
export const FLAVORS = {
  cn: {
    userData: join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Today CN"),
    api: "https://api.todayai.cn",
    auth: "https://auth.todayai.cn",
    origin: "http://today-desktop.localhost",
    oauthClientId: "Bh2VwEojzfuJw4kBGuLQf3wxGEoupUnx",
  },
  global: {
    userData: join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "Today"),
    api: "https://api.today.ai",
    auth: "https://auth.today.ai",
    origin: "http://today-desktop.localhost",
    oauthClientId: "Bh2VwEojzfuJw4kBGuLQf3wxGEoupUnx",
    authStyle: "oauth2", // 国际版走 POST /api/auth/oauth2/token（国内版是 GET /api/auth/token）
  },
};

const LOG_FILE = process.env.TODAY_BRIDGE_LOG || "";
const log = (msg) => {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  // 插件宿主把桥的 stdout 吞掉了，落一份文件好排障
  if (LOG_FILE) {
    try {
      appendFileSync(LOG_FILE, line + String.fromCharCode(10));
    } catch {
      /* 日志失败不影响服务 */
    }
  }
};

// ── 凭据 ────────────────────────────────────────────────
let cachedKey = null;
let cachedKeyDir = "";

function dpapiUnprotect(data) {
  const ps = `
Add-Type -AssemblyName System.Security
$in=[Convert]::FromBase64String('${data.toString("base64")}')
$out=[System.Security.Cryptography.ProtectedData]::Unprotect($in,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($out)`;
  const out = execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    encoding: "utf8", windowsHide: true, timeout: 15000,
  }).trim();
  return Buffer.from(out, "base64");
}

function aesKey(dir) {
  if (cachedKey && cachedKeyDir === dir) return cachedKey;
  const ls = JSON.parse(readFileSync(join(dir, "Local State"), "utf8"));
  const enc = Buffer.from(ls.os_crypt.encrypted_key, "base64");
  if (enc.subarray(0, 5).toString() !== "DPAPI") throw new Error("os_crypt key is not DPAPI-protected");
  cachedKey = dpapiUnprotect(enc.subarray(5));
  cachedKeyDir = dir;
  return cachedKey;
}

function decryptSlot(file, key) {
  const b = readFileSync(file);
  if (b.subarray(0, 3).toString() !== "v10") throw new Error("credential file is not v10");
  const d = createDecipheriv("aes-256-gcm", key, b.subarray(3, 15));
  d.setAuthTag(b.subarray(b.length - 16));
  return JSON.parse(Buffer.concat([d.update(b.subarray(15, b.length - 16)), d.final()]).toString("utf8"));
}

function readRecord(flavor) {
  const dir = flavor.userData;
  if (!existsSync(join(dir, "account-credentials.head"))) {
    throw new Error(`no Today sign-in found for ${flavor === FLAVORS.cn ? "Today CN" : "Today"}`);
  }
  const key = aesKey(dir);
  const head = decryptSlot(join(dir, "account-credentials.head"), key);
  const primary = decryptSlot(join(dir, `account-credentials.slot-${head.slotIndex === 0 ? "a" : "b"}`), key);
  if (primary.generation === head.generation) return primary.record;
  let best = primary;
  for (const s of ["slot-a", "slot-b"]) {
    try {
      const r = decryptSlot(join(dir, `account-credentials.${s}`), key);
      if (r.generation > best.generation) best = r;
    } catch { /* 槽位不可读就跳过 */ }
  }
  return best.record;
}

function jwtSub(token) {
  try {
    const p = JSON.parse(
      Buffer.from(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
    );
    return p.email || p.sub || "";
  } catch { return ""; }
}

function jwtExp(token) {
  try {
    const p = JSON.parse(
      Buffer.from(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
    );
    return p.exp || 0;
  } catch { return 0; }
}

let tokenCache = { token: "", exp: 0, dir: "" };

// bearerFrom 解析插件发来的 Authorization。JWT 由插件（Magpie）保存并续期，
// 桥直接用它，不再读桌面凭据文件——桌面客户端关掉也不影响。
function bearerFrom(req) {
  const raw = String(req.headers?.authorization || "");
  const m = raw.match(/^Bearer\s+(.+)$/i);
  if (!m) return "";
  const token = m[1].trim();
  // 粗校验：JWT 三段的才算真令牌；占位 key 之类忽略
  return token.split(".").length === 3 ? token : "";
}

async function accessToken(flavor, bearer = "") {
  const now = Math.floor(Date.now() / 1000);
  if (bearer && jwtExp(bearer) - now > 30) {
    return bearer;
  }
  // 没有 bearer（或过期）：回退桌面凭据文件（用于 curl 调试 / 插件未登录时）
  const rec = readRecord(flavor);
  if (rec.accessToken && jwtExp(rec.accessToken) - now > 60) {
    tokenCache = { token: rec.accessToken, exp: jwtExp(rec.accessToken), dir: flavor.userData };
    return rec.accessToken;
  }
  if (tokenCache.token && tokenCache.dir === flavor.userData && tokenCache.exp - now > 60) {
    return tokenCache.token;
  }
  let token;
  if (flavor.authStyle === "oauth2") {
    // 国际版：POST /api/auth/oauth2/token（form），返回 access_token
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: flavor.oauthClientId,
      refresh_token: rec.refreshCredential,
      resource: flavor.api,
    });
    const r = await fetch(new URL("/api/auth/oauth2/token", flavor.auth), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: flavor.origin },
      body: form.toString(),
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) throw new Error(`today oauth2 ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    token = j.access_token || j.token;
  } else {
    // 国内版：GET /api/auth/token（Bearer 会话令牌），返回 token
    const r = await fetch(new URL("/api/auth/token", flavor.auth), {
      headers: { Authorization: `Bearer ${rec.refreshCredential}`, Origin: flavor.origin },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(`today auth ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    token = j.token || j.accessToken;
  }
  if (!token) throw new Error("today auth returned no token");
  tokenCache = { token, exp: jwtExp(token), dir: flavor.userData };
  log(`token refreshed (${Math.max(0, tokenCache.exp - now)}s)`);
  return token;
}

// ── API ────────────────────────────────────────────────
let chain = Promise.resolve();
const serialize = (fn) => {
  const p = chain.then(fn, fn);
  chain = p.then(() => {}, () => {});
  return p;
};

async function api(flavor, method, path, body, timeout = 120000, bearer = "") {
  const token = await accessToken(flavor, bearer);
  const r = await fetch(flavor.api + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`today api ${r.status} ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

let modelsCache = { ids: [], at: 0, dir: "" };

// 模型目录：默认用实测白名单。磁盘上有缓存（含手动探测结果）就用缓存。
// 设置 TODAY_PROBE_MODELS=1 时做一次慢速全量探测（每 1.5 秒一个），结果写入缓存。
const MODEL_CACHE_TTL = 24 * 3600 * 1000;
const modelCacheFile = (flavor) => join(flavor.userData, "today-bridge-models.json");

function loadModelCache(flavor) {
  try {
    const j = JSON.parse(readFileSync(modelCacheFile(flavor), "utf8"));
    if (Array.isArray(j.models) && j.models.length && Date.now() - (j.at || 0) < MODEL_CACHE_TTL) return j.models;
  } catch { /* 没缓存 */ }
  return null;
}

function saveModelCache(flavor, ids) {
  try {
    writeFileSync(modelCacheFile(flavor), JSON.stringify({ at: Date.now(), models: ids }), "utf8");
  } catch { /* 缓存写不进去不影响使用 */ }
}

async function probeSelectable(flavor, bearer = "") {
  let all = [];
  try {
    const j = await api(flavor, "GET", "/v1/llm/models", undefined, 120000, bearer);
    all = (j.models || []).map((m) => m.modelId).filter(Boolean);
  } catch {
    return [];
  }
  const token = await accessToken(flavor, bearer);
  const ok = [];
  for (const id of all) {
    try {
      const r = await fetch(`${flavor.api}/v1/model-services/selection`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ optionId: `model.${id}` }),
        signal: AbortSignal.timeout(15000),
      });
      if (r.ok) ok.push(id);
    } catch { /* 单个失败跳过 */ }
    await new Promise((r) => setTimeout(r, 400));
  }
  // 探测会改账号选择，切回默认
  if (ok.length) {
    try { await selectModel(flavor, defaultsFor(flavor).find((m) => ok.includes(m)) || ok[0]); } catch { /* ignore */ }
  }
  log(`probe: ${ok.length}/${all.length} selectable`);
  return ok;
}

async function listModels(flavor, bearer = "") {
  if (modelsCache.dir === flavor.userData && modelsCache.ids.length && Date.now() - modelsCache.at < MODEL_CACHE_TTL) {
    return modelsCache.ids;
  }
  const cached = loadModelCache(flavor);
  let ids = cached || defaultsFor(flavor);
  if (process.env.TODAY_PROBE_MODELS === "1") {
    const probed = await probeSelectable(flavor, bearer);
    if (probed.length) {
      ids = probed;
      saveModelCache(flavor, probed);
    }
  }
  modelsCache = { ids, at: Date.now(), dir: flavor.userData };
  return ids;
}

// 账号级模型选择。客户端用的是 /v1/model-services/selection；旧接口
// /v1/pricing/model-option 只在它不认识时兜底。
async function selectModel(flavor, id, bearer = "") {
  const token = await accessToken(flavor, bearer);
  const body = JSON.stringify({ optionId: `model.${id}` });
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const first = await fetch(`${flavor.api}/v1/model-services/selection`, {
    method: "PUT", headers, body, signal: AbortSignal.timeout(15000),
  });
  if (first.ok) return;
  const text = await first.text();
  if (first.status === 404) {
    // 老版本或别的 realm：退回 pricing 接口
    const r = await fetch(`${flavor.api}/v1/pricing/model-option`, {
      method: "PUT", headers, body, signal: AbortSignal.timeout(15000),
    });
    if (r.ok) return;
    throw new Error(`select ${id}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  }
  throw new Error(`select ${id}: ${first.status} ${text.slice(0, 200)}`);
}

// ── 会话 ────────────────────────────────────────────────
// Today 只有消息式接口：POST /v1/messages {message, clientMessageId} → 202 {threadId}
// 然后轮询 GET /v1/messages?threadId=… 直到 assistant + isFinal。
// 同一 threadId 会带上服务端上下文，所以桥按"对话"维持 thread 映射。
const threads = new Map(); // key → { id, at }
const THREAD_TTL = 30 * 60 * 1000;

function threadKey(flavor, messages) {
  // 用首条消息 + 角色序列做指纹：同一段对话历史 → 同一个 Today thread
  const first = messages[0];
  const seed = JSON.stringify([messages.length <= 2, first && first.role, first && String(first.content).slice(0, 120)]);
  return `${flavor.userData}|${seed}`;
}

function getThread(key) {
  const t = threads.get(key);
  if (!t) return null;
  if (Date.now() - t.at > THREAD_TTL) {
    threads.delete(key);
    return null;
  }
  return t.id;
}

const sysHint = (messages) => {
  const sys = messages.filter((m) => m.role === "system").map((m) => textOf(m)).filter(Boolean);
  return sys.length ? `[系统提示] ${sys.join("\n")}\n\n` : "";
};

function textOf(m) {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content
      .map((p) => (p.type === "text" ? p.text : p.type === "image_url" ? "[图片]" : ""))
      .filter(Boolean)
      .join("");
  }
  return "";
}

function buildPrompt(messages) {
  const sys = messages.filter((m) => m.role === "system").map(textOf).filter(Boolean);
  const chat = messages.filter((m) => m.role !== "system");
  const lastUser = [...chat].reverse().find((m) => m.role === "user");
  const history = chat.slice(0, chat.lastIndexOf(lastUser));
  const parts = [];
  if (sys.length) parts.push(`[系统提示]\n${sys.join("\n")}`);
  for (const m of history) {
    const t = textOf(m);
    if (!t) continue;
    parts.push(m.role === "assistant" ? `[助手]\n${t}` : m.role === "tool" ? `[工具结果]\n${t}` : t);
  }
  const lu = lastUser ? textOf(lastUser) : chat.length ? textOf(chat[chat.length - 1]) : "";
  if (parts.length) parts.push(`[以上是此前的对话，请接着回答]`);
  parts.push(lu);
  return parts.join("\n\n");
}

async function ask(flavor, messages, modelId, { timeoutMs = 180000, pollMs = 1000, bearer = "" } = {}) {
  return serialize(async () => {
    try {
      await selectModel(flavor, modelId, bearer);
    } catch (e) {
      // 国际版免费账号无权切模型（403 auth.forbidden），但对话本身可用：
      // 不切换，直接用账号当前选中的模型回答，并如实记日志。
      log(`select ${modelId} failed, using current model: ${e.message}`);
    }
    const key = threadKey(flavor, messages);
    const prompt = buildPrompt(messages);
    const existing = getThread(key);
    const body = { message: prompt, clientMessageId: randomId() };
    if (existing) body.threadId = existing;
    const sent = await api(flavor, "POST", "/v1/messages", body, 120000, bearer);
    const threadId = sent.threadId;
    threads.set(key, { id: threadId, at: Date.now() });
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      await new Promise((r) => setTimeout(r, pollMs));
      const page = await api(flavor, "GET", `/v1/messages?threadId=${encodeURIComponent(threadId)}`, undefined, 30000, bearer);
      const msgs = (page.data || []).filter((m) => m.threadId === threadId);
      const last = msgs[msgs.length - 1];
      if (last && last.role === "assistant" && last.isFinal) {
        return { text: last.content || "", threadId, ms: Date.now() - started };
      }
    }
    throw new Error("today reply timeout");
  });
}

const randomId = () =>
  globalThis.crypto?.randomUUID?.() || `b${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`;

// ── HTTP ────────────────────────────────────────────────
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

const chatBody = (model, text) => ({
  id: `chatcmpl-${randomId().replace(/-/g, "").slice(0, 24)}`,
  object: "chat.completion",
  created: Math.floor(Date.now() / 1000),
  model,
  choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
  usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
});

function flavorOf(req, url) {
  const name = (url.searchParams.get("flavor") || req.headers["x-today-flavor"] || DEFAULT_FLAVOR).toLowerCase();
  return FLAVORS[name] ? FLAVORS[name] : FLAVORS.cn;
}

export function createTodayServer({ flavor = FLAVORS[DEFAULT_FLAVOR] } = {}) {
  return createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || HOST}`);
    const fl = flavorOf(req, url);
    const bearer = bearerFrom(req);
    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
        let account = "";
        let models = [];
        try {
          account = bearer
            ? (jwtSub(bearer) || "signed-in (Magpie)")
            : ((readRecord(fl).user || {}).identifier || "");
          models = await listModels(fl, bearer);
        } catch (e) {
          return sendJson(res, 503, { status: "error", bridge: "today", version: VERSION, error: e.message });
        }
        return sendJson(res, 200, {
          status: "ok", bridge: "today", version: VERSION,
          flavor: fl === FLAVORS.cn ? "cn" : "global",
          account, models: models.length,
        });
      }
      if (req.method === "GET" && url.pathname === "/v1/models") {
        const ids = await listModels(fl, bearer);
        return sendJson(res, 200, {
          object: "list",
          data: ids.map((id) => ({
            id: `today/${id}`,
            object: "model",
            created: 0,
            owned_by: "today",
            name: id,
            architecture: { input_modalities: ["text"], output_modalities: ["text"] },
            context_length: 262144,
            max_output_tokens: 32768,
          })),
        });
      }
      if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/v1/completions")) {
        const body = await readBody(req);
        const model = String(body.model || "").replace(/^today\//, "") || "deepseek-v4.1-flash";
        const messages = Array.isArray(body.messages) ? body.messages
          : body.prompt ? [{ role: "user", content: String(body.prompt) }] : [];
        if (!messages.length) {
          return sendJson(res, 400, { error: { message: "messages is empty", type: "invalid_request_error" } });
        }
        if (Array.isArray(body.tools) && body.tools.length) {
          log(`tools ignored (Today has no function calling): ${body.tools.length}`);
        }
        const { text, ms } = await ask(fl, messages, model, { bearer });
        log(`${model} ok ${ms}ms ${text.length} chars`);
        if (body.stream) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          const id = `chatcmpl-${randomId().replace(/-/g, "").slice(0, 24)}`;
          const mk = (delta, finish) => `data: ${JSON.stringify({
            id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model,
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
          res.write(mk({ role: "assistant", content: "" }, null));
          res.write(mk({ content: text }, null));
          res.write(mk({}, "stop"));
          res.write("data: [DONE]\n\n");
          return res.end();
        }
        return sendJson(res, 200, chatBody(model, text));
      }
      // Anthropic 端点：ZCode / Claude Code 走这个
      if (req.method === "POST" && url.pathname === "/v1/messages") {
        const body = await readBody(req);
        const model = String(body.model || "").replace(/^today\//, "") || "deepseek-v4.1-flash";
        const messages = [];
        if (body.system) messages.push({ role: "system", content: body.system });
        for (const m of body.messages || []) messages.push(m);
        const { text, ms } = await ask(fl, messages, model, { bearer });
        log(`anthropic ${model} ok ${ms}ms`);
        return sendJson(res, 200, {
          id: `msg_${randomId().replace(/-/g, "").slice(0, 24)}`,
          type: "message", role: "assistant", model,
          content: [{ type: "text", text }],
          stop_reason: "end_turn", stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        });
      }
      sendJson(res, 404, { error: { message: `no route ${req.method} ${url.pathname}` } });
    } catch (e) {
      log(`ERROR ${req.method} ${url.pathname}: ${e && e.message}`);
      if (!res.headersSent) {
        sendJson(res, 502, { error: { message: String((e && e.message) || e), type: "upstream_error" } });
      }
    }
  });
}

// ── 入口 ────────────────────────────────────────────────
if (process.argv[1] && process.argv[1].endsWith("bridge.mjs")) {
  const flavor = FLAVORS[DEFAULT_FLAVOR];
  const server = createTodayServer({ flavor });
  server.listen(PORT, HOST, async () => {
    log(`today-bridge ${VERSION} on http://${HOST}:${PORT}/v1  →  ${flavor.api}`);
    try {
      const ids = await listModels(flavor);
      const who = (readRecord(flavor).user || {}).identifier || "signed-in";
      log(`account ${who}, ${ids.length} models`);
    } catch (e) {
      log(`account not ready: ${e.message}`);
    }
  });
}
