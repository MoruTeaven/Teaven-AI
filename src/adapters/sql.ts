/**
 * PG 执行器抽象。
 *
 * 为什么需要它：项目要跑在两种运行时上，PG 驱动不通用。
 * - Node 自建形态：node-postgres（`pg`），依赖 `node:net` / `node:tls`。
 * - celld / Workers 形态：**必须换 postgres.js**。celld 的 Node 兼容是 Partial，
 *   只实现 assert/async_hooks/buffer/diagnostics_channel/events/fs/os/path/
 *   stream/timers/promises/util，**没有 node:net 和 node:tls**；`pg` 在 celld 下
 *   import 虽成功但首次调用必抛。postgres.js 的包 exports 里带
 *   `"workerd": "./cf/src/index.js"` 条件导出，该构建用 polyfill 把
 *   net.Socket / tls.connect 换成 Workers 原生 TCP socket。
 *
 * 收益：d1-pg / kv-pg / task-queue 只依赖这个最小接口，换驱动时它们一行不用改。
 */

export interface QueryResultLike<T = any> {
  rows: T[];
  rowCount: number | null;
}

export interface SqlExecutor {
  query<T = any>(text: string, values?: unknown[]): Promise<QueryResultLike<T>>;
}

/** node-postgres 适配（Node 自建形态）——池自带 healthy check，无需额外处理。 */
export function createPgExecutor(pool: {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}): SqlExecutor {
  return {
    query: (text, values) => pool.query(text, values),
  };
}

/** 连接级错误（发生在数据写入 socket 之前，重试幂等安全）。 */
function isConnectionLevelError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = String((error as { code?: unknown }).code ?? "");
  if (code === "CONNECTION_CLOSED" || code === "CONNECTION_DESTROYED" || code === "CONNECTION_ENDED") {
    return true;
  }
  const message = String((error as { message?: unknown }).message ?? "").toLowerCase();
  return (
    message.includes("socket is closed") ||
    message.includes("connection closed") ||
    message.includes("connection terminated") ||
    message.includes("connection reset") ||
    message.includes("write after end")
  );
}

/** 查询超时哨兵：写入死 socket 后 promise 可能永久 pending，必须有超时兜底。 */
const QUERY_TIMEOUT = Symbol("query-timeout");
class QueryTimeoutError extends Error {
  readonly kind = QUERY_TIMEOUT;
  constructor(ms: number) {
    super(`query timed out after ${ms}ms`);
  }
}
function isQueryTimeout(error: unknown): boolean {
  return error instanceof QueryTimeoutError;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * postgres.js 适配（celld / Workers 形态）。
 *
 * `sql.unsafe(text, args)` 与 pg 的 `query(text, values)` 对齐（$n 占位符 + 行数组）。
 *
 * ── 为什么要超时 + 重建池 ──
 * celld 下中间层（HAProxy / isolate 回收）会关闭空闲连接，postgres.js 可能取到
 * 死 socket：底层 writer.write 要么立即 reject「socket is closed」，要么 promise
 * 永久 pending（查询挂起到 CDN 30s 超时 = 524）。两种都会让管理后台报错。
 * 单纯错误重试救不了 pending 的查询，所以给每个查询加 10s 超时；超时或连接级
 * 错误时调用 onStale() 丢弃整池（下一个查询拿到全新连接），再延迟重试。
 *
 * ── 为什么 onStale 只置空池引用、不 end 旧池 ──
 * 并发请求（如 overview 内部 Promise.all）可能仍持有旧池连接。强制 end 会打断
 * 在途查询导致挂起。置空引用让在途查询继续用旧池，新查询用新池，GC 回收旧池。
 *
 * 由于连接级错误/超时都发生在数据真正写入服务端之前，重试幂等安全。
 */
export function createPostgresExecutor(
  getSql: () => { unsafe(text: string, args?: unknown[]): Promise<any[]> },
  onStale?: () => void
): SqlExecutor {
  const MAX_ATTEMPTS = 3;
  const QUERY_TIMEOUT_MS = 10_000;
  const RETRY_DELAYS_MS = [100, 250];

  async function runOnce<T>(text: string, values: unknown[]): Promise<QueryResultLike<T>> {
    const pending = getSql().unsafe(text, values);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new QueryTimeoutError(QUERY_TIMEOUT_MS)), QUERY_TIMEOUT_MS);
    });
    try {
      const rows = await Promise.race([pending, timeout]);
      // postgres.js 的 Result 自带 count（受影响行数），node-postgres 用 rowCount。
      // 无 RETURNING 的写操作 rows.length=0，必须读 count 才拿得到真实行数。
      const count = (rows as { count?: number }).count;
      return { rows: rows as T[], rowCount: typeof count === "number" ? count : rows.length };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return {
    async query<T = any>(text: string, values: unknown[] = []) {
      const isRead = /^\s*SELECT\b/i.test(text);
      let lastError: unknown;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        try {
          return await runOnce<T>(text, values);
        } catch (error) {
          lastError = error;
          // 连接级错误发生在数据写入 socket 之前，读写都可安全重试；
          // 查询超时可能已把 SQL 送达服务端，只有只读 SELECT 重试才幂等安全。
          const retryable = isConnectionLevelError(error) || (isRead && isQueryTimeout(error));
          if (!retryable || attempt === MAX_ATTEMPTS - 1) throw error;
          // 丢弃旧池引用，下一次尝试用全新连接。
          try { onStale?.(); } catch { /* 重置失败不影响重试 */ }
          await delay(RETRY_DELAYS_MS[attempt] ?? 100);
        }
      }
      throw lastError;
    },
  };
}
