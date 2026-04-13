/**
 * Jarvis paywall renderer & sender（微信个人号版）。
 *
 * 流程：
 *   1. 调 billing-service 创建 alipay Precreate 订单
 *   2. 把订单的 qr_code URL 渲染成 PNG buffer（qrcode）
 *   3. 写到 /tmp/weixin-paywall-<out_trade_no>.png
 *   4. 用 weixin 插件的 sendWeixinMediaFile 上传 + 发图 + 带文字说明
 *
 * wecom 版是 wsClient.uploadMedia(Buffer)，weixin 这边没有 Buffer API，
 * 必须走 "写文件 → filePath" 这条路（sendWeixinMediaFile 内部会 upload + send）。
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import QRCode from "qrcode";
import { createOrder, type BillingConfig, type WeixinSendParams, type RuntimeLike } from "./jarvis-billing-check.js";
import { sendMessageWeixin } from "./messaging/send.js";
import { sendWeixinMediaFile } from "./messaging/send-media.js";

const PRICE_CNY = 20.0;
const SUBJECT = "会员 1 个月";

/** 渲染 URL 为 512x512 PNG buffer。 */
async function renderQrPng(url: string): Promise<Buffer> {
  return await QRCode.toBuffer(url, {
    type: "png",
    width: 512,
    margin: 2,
    errorCorrectionLevel: "M",
  });
}

/** 文字说明：reason 决定文案。 */
function formatPaywallText(params: {
  quotaTotal: number;
  reason: string;
  amount: number;
  expiresAt: string;
}): string {
  const { quotaTotal, reason, amount, expiresAt } = params;
  const priceStr = `${amount.toFixed(2)} 元`;
  const lines: string[] = [];
  if (reason === "free_exceeded") {
    lines.push(`📣 免费额度已用完（前 ${quotaTotal} 条免费）`);
  } else if (reason === "membership_expired") {
    lines.push(`📣 会员已过期`);
  } else {
    lines.push(`📣 需要开通会员继续使用`);
  }
  lines.push("");
  lines.push(`💰 ${priceStr} / 月，支付宝扫码开通`);
  lines.push("");
  lines.push(`⏱ 二维码 15 分钟内有效`);
  if (expiresAt) {
    lines.push(`    （${expiresAt}）`);
  }
  lines.push("");
  lines.push(`📸 扫码完成支付后，再发消息即可继续对话`);
  return lines.join("\n");
}

export interface PaywallResult {
  ok: boolean;
  error?: string;
}

/** 发 paywall (文字 + QR 图片) 回用户。 */
export async function sendPaywall(params: {
  sendParams: WeixinSendParams;
  userId: string;
  billingCfg: BillingConfig;
  quotaTotal: number;
  reason: string;
  runtime: RuntimeLike;
}): Promise<PaywallResult> {
  const { sendParams, userId, billingCfg, quotaTotal, reason, runtime } = params;

  // Step 1 — 创建订单
  let order;
  try {
    order = await createOrder({
      endpoint: billingCfg.endpoint,
      userId,
      channel: billingCfg.channel,
      amount: PRICE_CNY,
      subject: SUBJECT,
    });
  } catch (err) {
    runtime.error?.(`[paywall] createOrder failed: ${String(err)}`);
    return { ok: false, error: `createOrder failed: ${String(err)}` };
  }

  // Step 2 — 渲染 QR PNG 到本地文件
  let pngBuffer: Buffer;
  try {
    pngBuffer = await renderQrPng(order.qr_code);
  } catch (err) {
    runtime.error?.(`[paywall] QR render failed: ${String(err)}`);
    return { ok: false, error: `qr render failed: ${String(err)}` };
  }

  const tmpDir = path.join(os.tmpdir(), "weixin-paywall");
  await fs.mkdir(tmpDir, { recursive: true });
  const pngPath = path.join(tmpDir, `paywall-${order.out_trade_no}.png`);
  try {
    await fs.writeFile(pngPath, pngBuffer);
  } catch (err) {
    runtime.error?.(`[paywall] write PNG file failed: ${String(err)}`);
    return { ok: false, error: `write png failed: ${String(err)}` };
  }

  const text = formatPaywallText({
    quotaTotal,
    reason,
    amount: order.amount,
    expiresAt: order.expires_at,
  });

  // Step 3 — 先发文字说明
  try {
    await sendMessageWeixin({
      to: sendParams.to,
      text,
      opts: {
        baseUrl: sendParams.baseUrl,
        token: sendParams.token,
        contextToken: sendParams.contextToken,
      },
    });
    runtime.log?.(`[paywall] text prompt sent to=${sendParams.to}`);
  } catch (err) {
    runtime.error?.(`[paywall] text send failed: ${String(err)}`);
    return { ok: false, error: `text send failed: ${String(err)}` };
  }

  // Step 4 — 再上传 + 发 QR 图（作为独立消息气泡）
  try {
    await sendWeixinMediaFile({
      filePath: pngPath,
      to: sendParams.to,
      text: "",
      opts: {
        baseUrl: sendParams.baseUrl,
        token: sendParams.token,
        contextToken: sendParams.contextToken,
      },
      cdnBaseUrl: sendParams.cdnBaseUrl,
    });
    runtime.log?.(`[paywall] QR image sent to=${sendParams.to}`);
  } catch (err) {
    runtime.error?.(`[paywall] QR image send failed: ${String(err)}`);
    return { ok: false, error: `qr image send failed: ${String(err)}` };
  }

  return { ok: true };
}
