// 读取 Today 桌面端凭据信息（只读，不导出令牌）。
// 完整解密/刷新逻辑在 bridge.mjs；这里只给 Magpie 插件提供“是否登录 / 账号名 / generation”。

import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";

export const flavors = {
  cn: {
    id: "today",
    name: "Today CN",
    userData: join(process.env.APPDATA || "", "Today CN"),
  },
  global: {
    id: "today-global",
    name: "Today Global",
    userData: join(process.env.APPDATA || "", "Today"),
    authStyle: "oauth2", // POST /api/auth/oauth2/token（国内版是 GET /api/auth/token）
  },
};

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

export function readCredentialInfo(flavorName) {
  const rec = decodeRecord(flavorName);
  return {
    identifier: (rec.record.user || {}).identifier || (rec.record.user || {}).email || "",
    generation: rec.generation ?? 0,
    expiresAt: rec.record.accessTokenExpiresAt || 0,
  };
}

// 长期令牌：CN 是 better-auth 会话令牌，Global 是 OAuth2 refresh_token，都是 32 字符。
// 只在“登录”那一刻读一次，之后由 Magpie 保存并自行续期。
export function readSession(flavorName) {
  const rec = decodeRecord(flavorName);
  const token = rec.record.refreshCredential;
  if (!token) throw new Error("Today 凭据里没有会话令牌，请在桌面端重新登录");
  return {
    sessionToken: token,
    identifier: (rec.record.user || {}).identifier || (rec.record.user || {}).email || "",
    generation: rec.generation ?? 0,
  };
}

function decodeRecord(flavorName) {
  const fl = flavors[flavorName];
  if (!fl) throw new Error(`unknown flavor ${flavorName}`);
  const dir = fl.userData;
  const headFile = join(dir, "account-credentials.head");
  if (!existsSync(headFile)) throw new Error("Today 未登录：找不到凭据文件");
  const ls = JSON.parse(readFileSync(join(dir, "Local State"), "utf8"));
  const key = dpapiUnprotect(Buffer.from(ls.os_crypt.encrypted_key, "base64").subarray(5));
  const dec = (name) => {
    const b = readFileSync(join(dir, `account-credentials.${name}`));
    const d = createDecipheriv("aes-256-gcm", key, b.subarray(3, 15));
    d.setAuthTag(b.subarray(b.length - 16));
    return JSON.parse(Buffer.concat([d.update(b.subarray(15, b.length - 16)), d.final()]).toString("utf8"));
  };
  const head = dec("head");
  const slot = dec(`slot-${head.slotIndex === 0 ? "a" : "b"}`);
  return { generation: slot.generation ?? 0, record: slot.record || {} };
}

import { createDecipheriv } from "node:crypto";
