// Today 的登录与令牌：由插件在 Magpie 里完成，不依赖桌面客户端常驻。
//
// 两个 realm：
//   CN     https://api.todayai.cn / https://auth.todayai.cn
//          会话令牌（32 字符）→ GET  /api/auth/token          → {token: JWT(10min)}
//   Global https://api.today.ai    / https://auth.today.ai
//          刷新令牌（32 字符）→ POST /api/auth/oauth2/token   → {access_token, refresh_token, expires_in}
//
// 首次“登录”读一次桌面端凭据文件拿到长期令牌，之后 Magpie 自己保存并续期；
// 桌面端关掉、退出甚至卸载都不影响。

import { readSession } from "./credentials.mjs";
import { flavors } from "./credentials.mjs";

const REALMS = {
  cn: {
    api: "https://api.todayai.cn",
    auth: "https://auth.todayai.cn",
    oauthClientId: "",
  },
  global: {
    api: "https://api.today.ai",
    auth: "https://auth.today.ai",
    oauthClientId: "Bh2VwEojzfuJw4kBGuLQf3wxGEoupUnx",
  },
};

const ORIGIN = "http://today-desktop.localhost";
const JWT_TTL_MS = 10 * 60 * 1000;
const REFRESH_LEAD_MS = 4 * 60 * 1000;

function jwtExp(token) {
  try {
    const p = JSON.parse(
      Buffer.from(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
    );
    return (p.exp || 0) * 1000;
  } catch {
    return 0;
  }
}

async function request(url, init, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
      const text = await r.text();
      if (r.ok) return JSON.parse(text || "{}");
      const err = new Error(`${r.status} ${text.slice(0, 200)}`);
      err.status = r.status;
      throw err;
    } catch (e) {
      lastErr = e;
      // 只对网络错误重试，4xx/5xx 直接抛
      if (e.status) throw e;
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw lastErr;
}

// mint 用长期令牌换一个新 JWT。
// 返回 { access, refresh, expires, rotated } —— rotated 为 true 表示服务端换了刷新令牌。
export async function mint(flavorName, refreshToken) {
  const realm = REALMS[flavorName];
  if (!realm) throw new Error(`unknown flavor ${flavorName}`);
  if (flavorName === "global") {
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: realm.oauthClientId,
      refresh_token: refreshToken,
      resource: realm.api,
    });
    const j = await request(`${realm.auth}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN },
      body: form.toString(),
    });
    const access = j.access_token;
    if (!access) throw new Error("oauth2 token returned no access_token");
    const nextRefresh = j.refresh_token || refreshToken;
    return {
      access,
      refresh: nextRefresh,
      expires: jwtExp(access) || Date.now() + (Number(j.expires_in || 600) * 1000),
      rotated: nextRefresh !== refreshToken,
    };
  }
  const j = await request(`${realm.auth}/api/auth/token`, {
    headers: { Authorization: `Bearer ${refreshToken}`, Origin: ORIGIN },
  });
  const access = j.token || j.accessToken;
  if (!access) throw new Error("today auth returned no token");
  return { access, refresh: refreshToken, expires: jwtExp(access) || Date.now() + JWT_TTL_MS, rotated: false };
}

// 登录：读一次桌面端凭据里的长期令牌，换成 JWT，并把长期令牌交给 Magpie 保存。
export async function signIn(flavorName) {
  const session = readSession(flavorName);
  const got = await mint(flavorName, session.sessionToken);
  return {
    type: "success",
    access: got.access,
    refresh: got.refresh,
    expires: got.expires,
    accountId: session.identifier,
    identifier: session.identifier,
  };
}

// 续期：先用手里的刷新令牌；服务端说它无效（401/invalid_grant）时，
// 回退读一次桌面端凭据（桌面端可能轮换过令牌）。都失败就返回 undefined，
// 让 Magpie 标记账号需要重新登录。
export async function renew(flavorName, auth) {
  if (!auth?.refresh) return undefined;
  try {
    const got = await mint(flavorName, auth.refresh);
    return {
      ...auth,
      access: got.access,
      refresh: got.refresh,
      expires: got.expires,
    };
  } catch (e) {
    if (e.status && e.status !== 401 && e.status !== 400) return undefined;
    // 回退：桌面端凭据
    try {
      const session = readSession(flavorName);
      const got = await mint(flavorName, session.sessionToken);
      return {
        ...auth,
        access: got.access,
        refresh: got.refresh,
        expires: got.expires,
        accountId: session.identifier,
        identifier: session.identifier,
      };
    } catch {
      return undefined;
    }
  }
}

export { REALMS, REFRESH_LEAD_MS };
