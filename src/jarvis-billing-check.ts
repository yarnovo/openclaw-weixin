/**
 * Jarvis billing-service HTTP client + high-level gate/increment helpers.
 *
 * 微信个人号版（fork 自 wecom 同名文件）。与 wecom 版的关键差别：
 *   - user identity 前缀改为 "weixin:"（billing-service 多 channel 路由时区分来源）
 *   - 不依赖 @wecom/aibot-node-sdk 的 WsFrame / WSClient
 *   - runBillingGate 通过 sendParams（baseUrl/token/contextToken/cdnBaseUrl）直接调 weixin 的 send API
 *   - 插件配置 key 改为 "weixin-paid-plugin"
 *
 * 高层 API（从 process-message.ts 里调）：
 *   - runBillingGate({ senderId, accountId, config, sendParams, runtime }) → "allowed" | "blocked"
 *   - recordBillingUsage({ senderId, accountId, config, runtime }) → void
 */
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";

const DEFAULT_ENDPOINT = "http://127.0.0.1:7788";
const CHECK_TIMEOUT_MS = 2_000;
const ORDER_TIMEOUT_MS = 10_000;

export interface BillingConfig {
  enabled: boolean;
  endpoint: string;
  channel: string;
  openMode: "fail_open" | "fail_closed";
}

export interface CheckResult {
  allowed: boolean;
  reason: string;
  quota_used: number;
  quota_total: number;
  membership: Record<string, unknown> | null;
}

export interface CreateOrderResult {
  out_trade_no: string;
  qr_code: string;
  amount: number;
  expires_at: string;
}

/** weixin:<accountId>/<fromUserId> — billing-service 里的主键。 */
export function buildBillingUserId(accountId: string, weixinUserId: string): string {
  const a = String(accountId || "default").trim();
  const u = String(weixinUserId || "").trim();
  if (!u) {
    throw new Error("buildBillingUserId: weixinUserId is empty");
  }
  return `weixin:${a}/${u}`;
}

/** 从 openclaw.json -> plugins["weixin-paid-plugin"].billing 里读取配置。 */
export function resolveBillingConfig(
  pluginCfg: { billing?: Partial<BillingConfig> } | undefined,
): BillingConfig {
  const raw = pluginCfg?.billing ?? {};
  return {
    enabled: raw.enabled !== false,
    endpoint: raw.endpoint || DEFAULT_ENDPOINT,
    channel: raw.channel || "weixin",
    openMode: raw.openMode === "fail_closed" ? "fail_closed" : "fail_open",
  };
}

/** POST /check — is this user allowed to send this message? */
export async function checkAccess(params: {
  endpoint: string;
  userId: string;
  channel: string;
}): Promise<CheckResult> {
  const url = `${params.endpoint.replace(/\/+$/, "")}/check`;
  const body = JSON.stringify({ user_id: params.userId, channel: params.channel });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), CHECK_TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: ac.signal,
    });
    const text = await resp.text();
    if (resp.status !== 200) {
      throw new Error(`billing-service /check returned ${resp.status}: ${text.slice(0, 200)}`);
    }
    const parsed = JSON.parse(text) as Partial<CheckResult>;
    return {
      allowed: Boolean(parsed.allowed),
      reason: String(parsed.reason || "unknown"),
      quota_used: Number(parsed.quota_used ?? 0),
      quota_total: Number(parsed.quota_total ?? 0),
      membership: (parsed.membership as Record<string, unknown>) || null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** POST /increment — 记录 1 条已消费消息。Non-fatal。 */
export async function incrementUsage(params: {
  endpoint: string;
  userId: string;
  channel: string;
}): Promise<boolean> {
  const url = `${params.endpoint.replace(/\/+$/, "")}/increment`;
  const body = JSON.stringify({ user_id: params.userId, channel: params.channel });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), CHECK_TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: ac.signal,
    });
    await resp.text();
    return resp.status === 200;
  } finally {
    clearTimeout(timer);
  }
}

/** POST /orders/create — 创建支付宝 Precreate 订单，返回 qr_code URL。 */
export async function createOrder(params: {
  endpoint: string;
  userId: string;
  channel: string;
  amount?: number;
  subject?: string;
}): Promise<CreateOrderResult> {
  const url = `${params.endpoint.replace(/\/+$/, "")}/orders/create`;
  const body = JSON.stringify({
    user_id: params.userId,
    channel: params.channel,
    amount: params.amount ?? 20.0,
    subject: params.subject || "会员 1 个月",
  });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ORDER_TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: ac.signal,
    });
    const text = await resp.text();
    if (resp.status !== 200) {
      throw new Error(`billing-service /orders/create returned ${resp.status}: ${text.slice(0, 200)}`);
    }
    const parsed = JSON.parse(text) as Partial<CreateOrderResult>;
    if (!parsed.qr_code) {
      throw new Error(`billing-service /orders/create returned no qr_code: ${text.slice(0, 200)}`);
    }
    return {
      out_trade_no: String(parsed.out_trade_no),
      qr_code: String(parsed.qr_code),
      amount: Number(parsed.amount ?? 20.0),
      expires_at: String(parsed.expires_at || ""),
    };
  } finally {
    clearTimeout(timer);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// High-level gate + increment（在 processOneMessage 里调）
// ─────────────────────────────────────────────────────────────────────────

export type GateDecision = "allowed" | "blocked";

/** 发消息所需的最小上下文，供 paywall-sender 直接调 weixin API。 */
export interface WeixinSendParams {
  to: string;            // 对方 user id（= ctx.To）
  contextToken?: string; // 消息 context token（多轮 reply 用）
  baseUrl: string;
  cdnBaseUrl: string;
  token?: string;
}

/** 简单 runtime 适配接口，用于 log/error 输出，配合插件自己的 logger。 */
export interface RuntimeLike {
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

/**
 * 高层 billing gate。在 processOneMessage 里 dispatch 之前调。
 * 返回 "allowed" → 继续 dispatch
 * 返回 "blocked" → 不 dispatch（paywall 已发）
 */
export async function runBillingGate(params: {
  senderId: string;
  accountId: string;
  config: OpenClawConfig;
  sendParams: WeixinSendParams;
  runtime: RuntimeLike;
}): Promise<GateDecision> {
  const { senderId, accountId, config, sendParams, runtime } = params;
  // openclaw plugin config path: config.plugins.entries["<plugin-id>"].config.billing
  const pluginCfg = (config as unknown as {
    plugins?: { entries?: Record<string, { config?: { billing?: Partial<BillingConfig> } }> };
  })?.plugins?.entries?.["weixin-paid-plugin"]?.config;
  const billingCfg = resolveBillingConfig(pluginCfg);
  if (!billingCfg.enabled) {
    return "allowed";
  }
  if (!senderId) {
    runtime.error?.(`[billing] senderId empty, fail_open`);
    return "allowed";
  }

  let userId: string;
  try {
    userId = buildBillingUserId(accountId, senderId);
  } catch (err) {
    runtime.error?.(`[billing] buildBillingUserId threw: ${String(err)}`);
    return "allowed";
  }

  let check: CheckResult;
  try {
    check = await checkAccess({ endpoint: billingCfg.endpoint, userId, channel: billingCfg.channel });
  } catch (err) {
    runtime.error?.(`[billing] /check failed for ${userId}: ${String(err)}`);
    if (billingCfg.openMode === "fail_closed") {
      runtime.error?.(`[billing] fail_closed mode → dropping message without paywall`);
      return "blocked";
    }
    return "allowed";
  }

  if (check.allowed) {
    runtime.log?.(
      `[billing] allowed user=${userId} reason=${check.reason} quota=${check.quota_used}/${check.quota_total}`,
    );
    return "allowed";
  }

  runtime.log?.(
    `[billing] blocked user=${userId} reason=${check.reason} quota=${check.quota_used}/${check.quota_total}`,
  );

  // Lazy import paywall sender 避免潜在循环依赖
  const { sendPaywall } = await import("./jarvis-paywall-sender.js");
  const r = await sendPaywall({
    sendParams,
    userId,
    billingCfg,
    quotaTotal: check.quota_total,
    reason: check.reason,
    runtime,
  });
  if (!r.ok) {
    runtime.error?.(`[billing] paywall send failed: ${r.error}`);
  }
  return "blocked";
}

/** dispatch 成功后记账。静默失败。 */
export async function recordBillingUsage(params: {
  senderId: string;
  accountId: string;
  config: OpenClawConfig;
  runtime: RuntimeLike;
}): Promise<void> {
  try {
    const { senderId, accountId, config, runtime } = params;
    const pluginCfg = (config as unknown as {
      plugins?: { entries?: Record<string, { config?: { billing?: Partial<BillingConfig> } }> };
    })?.plugins?.entries?.["weixin-paid-plugin"]?.config;
    const billingCfg = resolveBillingConfig(pluginCfg);
    if (!billingCfg.enabled) return;
    if (!senderId) return;
    const userId = buildBillingUserId(accountId, senderId);
    const ok = await incrementUsage({ endpoint: billingCfg.endpoint, userId, channel: billingCfg.channel });
    if (!ok) {
      runtime.error?.(`[billing] /increment returned non-200 for ${userId}`);
    }
  } catch (err) {
    params.runtime.error?.(`[billing] /increment threw: ${String(err)}`);
  }
}
