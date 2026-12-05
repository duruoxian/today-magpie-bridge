// Today bridge for Magpie
//
//   Agent ─► Magpie（原生供应商 today）─► 本地桥 127.0.0.1:18542 ─► api.todayai.cn
//
// Today 没有公开 API，桥负责把桌面客户端已登录的会话复用成 OpenAI / Anthropic
// 兼容接口（逆向结论见 README.md）。这个插件只做两件事：
//   1. 随 Magpie 插件宿主启动本地桥，宿主退出时一起回收；
//   2. 每 5 秒看护一次，桥掉线就重新拉起。
// 供应商本身是 Magpie 原生自定义供应商（providers.json 里的 today，指向
// http://127.0.0.1:18542/v1），名称、图标、模型都在 Magpie 设置页里改。
// 插件不声明 provider/auth —— 登录态直接复用 Today 客户端的凭据文件。

import { DEFAULT_PORT, DEFAULT_FLAVOR } from "./src/providers.mjs";
import { ensureBridge, watchBridge } from "./src/sidecar.mjs";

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

export const Today = (input, options = {}) => {
  const magpieOpts = isPlainObject(input?.magpie?.options) ? input.magpie.options : {};
  const port = clampInt(Number(options.port ?? magpieOpts.port) || DEFAULT_PORT, DEFAULT_PORT, 1024, 65535);
  const flavor = String(options.flavor ?? magpieOpts.flavor ?? DEFAULT_FLAVOR);
  const log = (msg) => {
    try {
      input?.client?.app?.log?.({ service: "today", level: "info", message: msg });
    } catch { /* 日志失败不影响启动 */ }
  };
  const directory = input?.directory || process.cwd();
  const args = { directory, options: { port, flavor }, fetchImpl: options.fetchImpl, log };
  sharedBridge(`${directory}|${port}|${flavor}`, () => ensureBridge(args)).catch(() => {});
  watchBridge(args);
  return {};
};

export default Today;
