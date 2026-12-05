// Today bridge plugin for Magpie
//
// 一个插件导出两个 hook（和 WorkBuddy 的双版本插件同款做法）：
//   TodayCN      → 供应商 today        （国内版，todayai.cn，桌面目录 "Today CN"）
//   TodayGlobal  → 供应商 today-global （国际版，today.ai，桌面目录 "Today"）
//
// 两个供应商各自在 Magpie 设置页显示登录状态、各自可以登录。
// 登录后 Magpie 保存令牌并自动续期，**不依赖桌面客户端常驻**。
//
// 数据流：
//   Agent → Magpie（供应商 today / today-global，baseURL = 本地桥 /v1）
//         → 桥 127.0.0.1:18542（X-Today-Flavor 头区分；Bearer 是插件发的 JWT）
//         → api.todayai.cn / api.today.ai
//
// 逆向结论见 README.md。

import { DEFAULT_PORT } from "./src/providers.mjs";
import { ensureBridge, watchBridge } from "./src/sidecar.mjs";
import { flavors, readCredentialInfo } from "./src/credentials.mjs";
import { signIn, renew, REFRESH_LEAD_MS } from "./src/today-auth.mjs";
import { readUsage } from "./src/today-usage.mjs";
import { readFileSync } from "node:fs";

// 供应商图标：与 Today 客户端一致的渐变方块 + 两个白点（data URI，Magpie 只认 https/data:image）
const ICON = (() => {
  try {
    return "data:image/png;base64," + readFileSync(new URL("./icon.png", import.meta.url)).toString("base64");
  } catch {
    return "";
  }
})();

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const clampInt = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
};

const bridges = new Map();
function sharedBridge(key, factory) {
  let p = bridges.get(key);
  if (!p) {
    p = factory();
    bridges.set(key, p);
    p.catch(() => bridges.delete(key));
  }
  return p;
}

function makePlugin(flavor) {
  const site = flavors[flavor];
  return async (input, options = {}) => {
    const magpieOpts = isPlainObject(input?.magpie?.options) ? input.magpie.options : {};
    const port = clampInt(Number(options.port ?? magpieOpts.port) || DEFAULT_PORT, DEFAULT_PORT, 1024, 65535);
    const log = (msg) => {
      try { input?.client?.app?.log?.({ service: "today", level: "info", message: msg }); } catch { /* ignore */ }
    };
    const directory = input?.directory || process.cwd();
    const args = { directory, options: { port, flavor }, fetchImpl: options.fetchImpl, log };
    sharedBridge(`${directory}|${port}|${flavor}`, () => ensureBridge(args)).catch(() => {});
    watchBridge(args);

    const api = `http://127.0.0.1:${port}/v1`;

    return {
      config(config) {
        config.provider[site.id] = {
          name: site.name,
          npm: "@ai-sdk/openai-compatible",
          api,
          ...(config.provider[site.id] || {}),
        };
      },

      provider: {
        id: site.id,
        async models(provider, ctx = {}) {
          const auth = ctx?.auth;
          const headers = {};
          if (auth?.access) headers.Authorization = `Bearer ${auth.access}`;
          try {
            const r = await fetch(`${api}/models?flavor=${flavor}`, {
              headers,
              signal: AbortSignal.timeout(15000),
            });
            if (!r.ok) return provider.models;
            const j = await r.json();
            const out = {};
            for (const m of j.data || []) {
              // 每个模型自带 api.url：Magpie 的插件供应商靠这个定位端点
              out[m.name] = {
                id: m.name,
                providerID: site.id,
                name: m.name,
                api: { id: m.name, url: api, npm: "@ai-sdk/openai-compatible" },
                status: "active",
                headers: {},
                options: {},
                cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
                limit: { context: 262144, output: 32768 },
                capabilities: {
                  temperature: true,
                  reasoning: true,
                  attachment: false,
                  toolcall: false,
                  input: { text: true, image: false, audio: false, video: false, pdf: false },
                  output: { text: true, image: false, audio: false, video: false, pdf: false },
                  interleaved: false,
                },
              };
            }
            return Object.keys(out).length ? out : provider.models;
          } catch {
            return provider.models;
          }
        },
      },

      auth: {
        provider: site.id,
        ...(ICON ? { icon: ICON } : {}),
        refreshLead: REFRESH_LEAD_MS,
        // 续期：Magpie 到期前会调用；返回新令牌则保存
        refresh: (auth) => renew(flavor, auth),
        // 额度卡：套餐 + 用量（主窗口参与路由，分项只展示）
        usage: (getAuth) => readUsage(flavor, getAuth),
        async loader(getAuth) {
          const auth = await getAuth();
          if (!auth?.access) return {};
          return {
            baseURL: api,
            // 占位 key：真正的 Authorization 在 fetch 里按当前令牌设置（令牌 10 分钟一换）
            apiKey: "today-bridge",
            async fetch(request, init) {
              const headers = new Headers(init?.headers ?? (request instanceof Request ? request.headers : undefined));
              // 每次请求都取最新令牌：Magpie 的 refresh 钩子会在到期前续期
              let fresh = auth;
              try { fresh = (await getAuth()) ?? auth; } catch { /* 用缓存 */ }
              if (fresh?.access) headers.set("Authorization", `Bearer ${fresh.access}`);
              headers.set("X-Today-Flavor", flavor);
              headers.delete("content-length");
              return globalThis.fetch(request, { ...init, headers });
            },
          };
        },
        methods: [
          {
            type: "oauth",
            label: `${site.name} 桌面端登录`,
            labels: { zh: `${site.name} 桌面端登录` },
            // 点“登录”时读一次桌面端凭据，换成 JWT 交 Magpie 保存。
            // 之后桌面端可关闭；只有令牌被服务端撤销时才需要再点一次。
            authorize: async () => ({
              url: "",
              instructions: `在桌面端 ${site.name} 登录一次即可；插件会把登录态存进 Magpie，之后不需要桌面端常驻。`,
              method: "auto",
              async callback() {
                try {
                  return await signIn(flavor);
                } catch (e) {
                  return { type: "failed", error: `${site.name} 未登录或凭据不可读：${e.message}` };
                }
              },
            }),
          },
        ],
      },
    };
  };
}

export const TodayCN = makePlugin("cn");
export const TodayGlobal = makePlugin("global");
export default TodayCN;
