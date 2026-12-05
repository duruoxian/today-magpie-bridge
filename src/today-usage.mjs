// 额度卡：把 Today 的 /v1/pricing/status 映射成 Magpie 的 usage 钩子形状。
//
// 上游字段（实测）：
//   data.status.plan                 "pro" | "free"
//   data.status.display.title        "Pro" / "Free"
//   data.status.display.subtitle     "Valid until 2027.03.05" / "Resets 2026.12.11"
//   data.status.entitlementEndsAt    套餐到期（ISO）
//   data.status.usage.period         "monthly" | "weekly"
//   data.status.usage.progress       已用百分比（13 = 13%）
//   data.status.usage.remainingPercent
//   data.status.usage.resetAt        下次重置（ISO）
//   data.status.usage.title          "Usage" / "Weekly Usage"
//   data.status.usage.progressText   "87% left"
//   data.status.usage.breakdown.items[].display.title / usedPercent
//
// Magpie 的窗口字段见 host.js 的 usageOf：name / used（百分比）/ resetsAt /
// display / aside …；`aside: true` 的窗口只展示，不参与路由。

const REALMS = {
  cn: { api: "https://api.todayai.cn", name: "Today CN" },
  global: { api: "https://api.today.ai", name: "Today Global" },
};

const pct = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : undefined);

export async function readUsage(flavor, getAuth) {
  const realm = REALMS[flavor];
  const auth = await getAuth().catch(() => null);
  if (!auth?.access) return { error: "not signed in", signIn: "kept" };

  let r;
  try {
    r = await fetch(`${realm.api}/v1/pricing/status`, {
      headers: { Authorization: `Bearer ${auth.access}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return { error: `${realm.name} didn't answer: ${e.message}`, signIn: "kept" };
  }
  if (r.status === 401) return { error: `${realm.name} refused the sign-in; sign in again`, signIn: "expired" };
  if (!r.ok) return { error: `${realm.name} answered ${r.status}`, signIn: "kept" };

  let status;
  try {
    status = (await r.json())?.data?.status;
  } catch {
    return { error: `${realm.name} sent no JSON`, signIn: "kept" };
  }
  if (!status) return { error: `${realm.name} sent no plan`, signIn: "kept" };

  const usage = status.usage ?? {};
  const windows = [];

  // 主窗口：套餐整体用量，参与路由
  const used = pct(usage.progress) ?? (typeof usage.remainingPercent === "number" ? pct(100 - usage.remainingPercent) : undefined);
  windows.push({
    name: usage.title || "Usage",
    ...(used === undefined ? {} : { used }),
    ...(usage.resetAt ? { resetsAt: usage.resetAt } : {}),
    ...(usage.progressText ? { display: usage.progressText } : {}),
    ...(usage.period === "weekly" ? { span: 7 } : {}),
  });

  // 分项用量：只展示，不参与路由（aside）
  for (const item of usage.breakdown?.items ?? []) {
    const name = item?.display?.title || item?.key;
    if (!name) continue;
    windows.push({
      name,
      ...(pct(item.usedPercent) === undefined ? {} : { used: pct(item.usedPercent) }),
      aside: true,
      ...(item.display?.percentText ? { display: item.display.percentText } : {}),
    });
  }

  return {
    plan: status.display?.title || status.plan || "",
    ...(status.entitlementEndsAt ? { until: status.entitlementEndsAt } : {}),
    windows,
    signIn: "kept",
  };
}
