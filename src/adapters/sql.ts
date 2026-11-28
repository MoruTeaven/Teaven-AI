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

/** node-postgres 适配（Node 自建形态）。 */
export function createPgExecutor(pool: {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}): SqlExecutor {
  return {
    query: (text, values) => pool.query(text, values),
  };
}

/** 判断是否为「连接级」瞬时错误（发生在数据写入前，重试幂等安全）。 */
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

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * postgres.js 适配（celld / Workers 形态）。
 *
 * 关键设计：不持有固定的 pool 引用，而是每次查询经 `getSql()` 取当前连接池。
 * celld 下 postgres.js 的连接池容易取出已被 HAProxy / isolate 回收的死 socket
 * （polyfill 的 writer.write 直接 reject "socket is closed"）。这类错误发生时
 * 数据并未写入 socket，重试幂等安全；但**同一批死连接会被连续取到**，单纯
 * 重放查询往往再次失败。因此在连接级错误时调用 `onStale()` 丢弃整个旧连接池，
 * 下一次尝试拿到全新连接，从根本上消除 stale socket。
 *
 * 写操作同样适用：错误发生在 socket 写入之前，查询未真正送达服务端。
 */
export function createPostgresExecutor(
  getSql: () => { unsafe(text: string, args?: unknown[]): Promise<any[]> },
  onStale?: () => void
): SqlExecutor {
  const MAX_ATTEMPTS = 4;
  const RETRY_DELAYS_MS = [50, 150, 300];

  async function run<T = any>(text: string, values: unknown[]): Promise<QueryResultLike<T>> {
    const rows = await getSql().unsafe(text, values);
    const count = (rows as { count?: number }).count;
    return { rows: rows as T[], rowCount: typeof count === "number" ? count : rows.length };
  }

  return {
    async query<T = any>(text: string, values: unknown[] = []) {
      let lastError: unknown;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        try {
          return await run<T>(text, values);
        } catch (error) {
          lastError = error;
          if (!isConnectionLevelError(error) || attempt === MAX_ATTEMPTS - 1) {
            throw error;
          }
          // 连接级错误发生在数据写入 socket 之前（底层 writer.write 直接
          // reject），查询未真正送达服务端，因此读/写都可安全重试。
          // 丢弃旧池（含全部 stale 连接），让下次尝试建立全新连接。
          try { onStale?.(); } catch { /* 重置失败不影响重试 */ }
          await delay(RETRY_DELAYS_MS[attempt] ?? 100);
        }
      }
      throw lastError;
    },
  };
}
