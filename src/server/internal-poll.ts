import type { Env } from "../types";
import { pollTaskQueue } from "../adapters/task-queue";
import type { SqlExecutor } from "../adapters/sql";

/**
 * 鍐呴儴杞瑙﹀彂绔偣锛圥OST /internal/poll锛夈€? *
 * 鑳屾櫙锛歝elld 鐨?cron cell 涓€鏃?alarm 杩囨湡锛堝疄娴嬪崱鍦?2026-12-17锛夊氨涓嶄細鍐嶈Е鍙戯紝
 * `scheduled` handler 闈欓粯鍋滄憜锛岄槦鍒楅噷鐨勪换鍔¤绛夊閮ㄨ鏃舵墠鎺ㄨ繘锛堝疄娴嬫帓闃?302s锛夈€? * 璇ョ鐐规妸 `pollTaskQueue` 鏆撮湶缁欐湰鏈?systemd timer锛屼娇闃熷垪鎵弿涓嶅啀渚濊禆 celld cron銆? *
 * 閴存潈锛氬鐢?WEBHOOK_SECRET锛圶-Cron-Secret 澶达級锛屼粎缁戝畾 127.0.0.1锛屼笉瀵瑰鏆撮湶銆? */
const POLL_PATH = "/internal/poll";

function safeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

export function isInternalPollRequest(request: Request): boolean {
  try {
    return new URL(request.url).pathname === POLL_PATH;
  } catch {
    return false;
  }
}

export async function handleInternalPoll(
  request: Request,
  env: Env,
  pool: SqlExecutor
): Promise<Response> {
  if (request.method !== "POST") {
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }

  const bindings = env as unknown as Record<string, unknown>;
  const expected = String(bindings.WEBHOOK_SECRET || bindings.webhookSecret || "");
  const given = request.headers.get("x-cron-secret") || "";
  if (!safeEqual(given, expected)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  const startedAt = Date.now();
  await pollTaskQueue(env, pool);
  return json({ ok: true, elapsed_ms: Date.now() - startedAt });
}

export { POLL_PATH };
