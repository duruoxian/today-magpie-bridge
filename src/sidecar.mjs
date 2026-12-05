import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT, DEFAULT_FLAVOR } from "./providers.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_VERSION = (() => { try { return JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8")).version; } catch { return ""; } })();
export const bundledBridge = path.join(here, "..", "bridge.mjs");

const starting = new Map();
const owned = new Map();
let exitHooksInstalled = false;

function installExitHooks() {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  const cleanup = () => {
    for (const child of owned.values()) {
      try { child.kill?.(); } catch { /* 退出 hook 不能抛错 */ }
    }
    owned.clear();
  };
  process.once("exit", cleanup);
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.once(sig, () => { cleanup(); process.exit(0); });
  }
}

async function isOurBridge(baseUrl, fetchImpl) {
  try {
    const res = await fetchImpl(`${baseUrl}/health`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return false;
    const info = await res.json().catch(() => ({}));
    return info?.status === "ok" && info?.bridge === "today" && (!PLUGIN_VERSION || info?.version === PLUGIN_VERSION);
  } catch {
    return false;
  }
}

async function doEnsure({ directory, options = {}, fetchImpl = fetch, log = () => {},
  healthTimeoutMs = 25000, pollIntervalMs = 250 }) {
  const port = Number(options.port) || DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`无效端口: ${options.port}`);
  const baseUrl = `http://127.0.0.1:${port}`;
  if (await isOurBridge(baseUrl, fetchImpl)) return { baseUrl, port, reused: true };

  if (!existsSync(bundledBridge)) throw new Error("找不到 bridge.mjs：插件文件不完整");

  const node = String(options.node || process.env.TODAY_NODE ||
    (process.platform === "win32" ? "node.exe" : "node"));
  const dataDir = path.join(directory || process.cwd(), "today");
  mkdirSync(dataDir, { recursive: true });
  const env = {
    ...process.env,
    TODAY_BRIDGE_PORT: String(port),
    TODAY_FLAVOR: String(options.flavor || DEFAULT_FLAVOR),
    TODAY_BRIDGE_LOG: path.join(dataDir, "bridge.log"),
  };
  log(`starting Today bridge on ${baseUrl}`);

  let child = null;
  let stderrTail = "";
  if (typeof Bun !== "undefined" && Bun.spawn) {
    child = Bun.spawn([node, bundledBridge], { env, stdio: ["ignore", "ignore", "pipe"], onExit: () => {} });
    const p = child?.stderr;
    if (p && typeof p.text === "function") {
      p.text().then((t) => { stderrTail = String(t || "").slice(-2000); }).catch(() => {});
    }
  } else {
    const { spawn } = await import("node:child_process");
    child = spawn(node, [bundledBridge], { env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    child.on("error", (err) => { stderrTail = String(err?.message || err); });
    child.stderr?.on("data", (c) => { stderrTail = (stderrTail + String(c)).slice(-2000); });
  }

  if (child?.pid) {
    owned.set(port, child);
    installExitHooks();
    try { writeFileSync(path.join(dataDir, "bridge.pid"), String(child.pid), "utf8"); } catch { /* 方便排障 */ }
  }

  const deadline = Date.now() + healthTimeoutMs;
  while (Date.now() < deadline) {
    if (await isOurBridge(baseUrl, fetchImpl)) return { baseUrl, port, reused: false };
    await sleep(pollIntervalMs);
  }
  try { child?.kill?.(); } catch { /* ignore */ }
  owned.delete(port);
  throw new Error(`桥启动超时（端口 ${port} 可能被占用；需要 Node.js 22+）${stderrTail ? `；stderr: ${stderrTail}` : ""}`);
}

export async function ensureBridge(args) {
  const port = Number(args.options?.port) || DEFAULT_PORT;
  let p = starting.get(port);
  if (!p) {
    p = doEnsure(args).finally(() => starting.delete(port));
    starting.set(port, p);
  }
  return p;
}

// 看护：命令行宿主先把桥拉起、桌面宿主复用、命令行退出时带走 —— 所以定时确认端口上还是我们的桥。
export function watchBridge(args, intervalMs = 5000) {
  const port = Number(args.options?.port) || DEFAULT_PORT;
  const baseUrl = `http://127.0.0.1:${port}`;
  const fetchImpl = args.fetchImpl || fetch;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      if (!(await isOurBridge(baseUrl, fetchImpl))) {
        starting.delete(port);
        await ensureBridge(args);
      }
    } catch (e) {
      args.log?.(`看护：桥未就绪: ${e?.message || e}`);
    } finally {
      busy = false;
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
