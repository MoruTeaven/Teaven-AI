/**
 * 异常邮件告警 — 对接 Teaven Email。
 *
 * 调用 Teaven Email 的 POST /v1/mail/send 把异常推给收件人。
 * 设计原则：
 *   - 零新增依赖，用原生 fetch。
 *   - 未配置收件人或 Key 时静默跳过，绝不阻断主流程。
 *   - 同一 alertKey 在去重窗口内只发一次，防刷。
 *   - 告警自身失败只写日志，不递归告警。
 */
import type { Env } from "../types";

/** 去重窗口：同一 alertKey 7 分钟内只发一次 */
const ALERT_DEDUP_MS = 7 * 60 * 1000;
/** 发送超时：别让告警拖住请求处理 */
const ALERT_TIMEOUT_MS = 7000;
/** 默认 Teaven Email 入口 */
const DEFAULT_EMAIL_BASE_URL = "https://email.chenyande.com";
/** 去重表超过此值时清理过期项，防内存无界增长 */
const DEDUP_TABLE_MAX = 777;

const recentAlerts = new Map<string, number>();

/**
 * 去重判定 + 记录：若 alertKey 在窗口内未曾发送过，记录当前时间并返回 true；
 * 已在窗口内则返回 false（跳过发送）。抽成独立函数便于单测。
 */
export function recordAlert(alertKey: string, now: number = Date.now()): boolean {
  const last = recentAlerts.get(alertKey);
  if (last !== undefined && now - last < ALERT_DEDUP_MS) {
    return false;
  }
  recentAlerts.set(alertKey, now);
  return true;
}

/**
 * 发送一封告警邮件。fire-and-forget：调用方用 `void sendAlert(...)` 或 `.catch(()=>{})`。
 *
 * @param env        运行时环境，读取 ALERT_EMAIL_TO / TEAVEN_EMAIL_API_KEY / TEAVEN_EMAIL_BASE_URL
 * @param alertKey   去重键，同类异常在窗口内只发一次（如 `http:POST:/v1/chat/completions`）
 * @param subject    邮件标题
 * @param body       邮件正文（纯文本）
 */
export async function sendAlert(env: Env, alertKey: string, subject: string, body: string): Promise<void> {
  const to = env.ALERT_EMAIL_TO;
  const apiKey = env.TEAVEN_EMAIL_API_KEY;
  // 未配置 → 静默跳过，不告警不报错
  if (!to || !apiKey) return;

  const now = Date.now();
  if (!recordAlert(alertKey, now)) return;

  // 偶尔清理过期项，防内存无界增长
  if (recentAlerts.size > DEDUP_TABLE_MAX) {
    for (const [k, t] of recentAlerts) {
      if (now - t >= ALERT_DEDUP_MS) recentAlerts.delete(k);
    }
  }

  const baseUrl = (env.TEAVEN_EMAIL_BASE_URL || DEFAULT_EMAIL_BASE_URL).replace(/\/+$/, "");

  try {
    const response = await fetch(`${baseUrl}/v1/mail/send`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        category: "SYSTEM",
        to,
        subject,
        text: body,
      }),
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.error(`[alert] Teaven Email returned ${response.status} for "${alertKey}"`);
    }
  } catch (err) {
    // 告警失败绝不影响主流程，也不递归告警
    console.error(`[alert] failed to send alert "${alertKey}":`, err);
  }
}
