// Today bridge plugin for Magpie
//
// 一个插件导出两个 hook（和 WorkBuddy 的双版本插件同款做法）：
//   TodayCN      → 供应商 today        （国内版，todayai.cn，桌面目录 "Today CN"）
//   TodayGlobal  → 供应商 today-global （国际版，today.ai，桌面目录 "Today"）
//
// 两个供应商各自在 Magpie 设置页显示登录状态、各自可以登录。
// 两者共用同一个本地桥（127.0.0.1:18542）：桥按 X-Today-Flavor 头选择
// 从哪个桌面客户端的凭据目录读登录态、发往哪个 API 域名。
//
// 逆向结论见 README.md。

import { DEFAULT_PORT } from "./src/providers.mjs";
import { ensureBridge, watchBridge } from "./src/sidecar.mjs";
import { readCredentialInfo, flavors } from "./src/credentials.mjs";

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
    const logIn = async () => {
      const info = readCredentialInfo(flavor);
      // 桌面端登录态在凭据文件里；这里只把它登记给 Magpie 显示“已登录”。
      // access/refresh 由 refresh() 每次现读，桥也不依赖这里存的值。
      return {
        type: "success",
        access: `desktop-${info.generation}`,
        refresh: `desktop-${flavor}`,
        expires: Date.now() + 10 * 60 * 1000,
        accountId: info.identifier,
        identifier: info.identifier,
      };
    };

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
        async models(provider) {
          try {
            const r = await fetch(`${api}/models?flavor=${flavor}`, { signal: AbortSignal.timeout(15000) });
            if (!r.ok) return provider.models;
            const j = await r.json();
            const out = {};
            for (const m of j.data || []) out[m.name] = { id: m.name, name: m.name };
            return Object.keys(out).length ? out : provider.models;
          } catch {
            return provider.models;
          }
        },
      },
      "chat.headers": async (inpt, output) => {
        const id = inpt?.model?.providerID ?? inpt?.provider?.info?.id;
        if (id === site.id) output.headers["X-Today-Flavor"] = flavor;
      },
      auth: {
        provider: site.id,
        refreshLead: 60 * 1000,
        async refresh(auth) {
          if (!auth) return undefined;
          try {
            const info = readCredentialInfo(flavor);
            return {
              ...auth,
              access: `desktop-${info.generation}`,
              expires: Date.now() + 10 * 60 * 1000,
              accountId: info.identifier,
            };
          } catch {
            return undefined;
          }
        },
        async loader(getAuth) {
          const auth = await getAuth();
          if (!auth) return {};
          return {
            baseURL: api,
            apiKey: "today-bridge",
            async fetch(input, init) {
              const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
              headers.set("X-Today-Flavor", flavor);
              headers.delete("content-length");
              return globalThis.fetch(input, { ...init, headers });
            },
          };
        },
        methods: [
          {
            type: "oauth",
            label: `${site.name} 桌面端登录`,
            labels: { zh: `${site.name} 桌面端登录` },
            authorize: async () => ({
              url: "",
              instructions: `请先在桌面端 ${site.name} 中登录；插件会直接复用它的登录态。`,
              method: "auto",
              async callback() {
                try {
                  return await logIn();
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
