import type { SqlExecutor } from "./sql";

/**
 * D1 兼容层：把 Workers D1 的 prepare().bind().first()/all()/run() 适配到 PostgreSQL。
 * - SQLite ? 占位符自动转 PG $n
 * - ON CONFLICT ... DO UPDATE SET x = excluded.x（PG 原生支持，无需转换）
 * - first() → 取首行；all() → { results }；run() → { meta: { changes: rowCount } }
 * 业务代码已用 if(env.DB) 守卫，注入此对象后无需改动。
 *
 * 只依赖 SqlExecutor，不关心底层是 node-postgres 还是 postgres.js。
 */
export function createD1Pg(pool: SqlExecutor) {
  return {
    prepare(sql: string) {
      const text = toPgPlaceholders(sql);
      let bindings: unknown[] = [];
      const stmt = {
        // 供 batch() 读取已绑定的语句；不属于 D1 公开 API。
        get _text() { return text; },
        get _bindings() { return bindings; },
        bind(...values: unknown[]) { bindings = values; return stmt; },
        async first<T>(): Promise<T | null> {
          const r = await pool.query(text, bindings);
          return (r.rows[0] as T) ?? null;
        },
        async all<T>(): Promise<{ results: T[] }> {
          const r = await pool.query(text, bindings);
          return { results: r.rows as T[] };
        },
        async run<T = unknown>(): Promise<{ results: T[]; meta: { changes: number } }> {
          const q = withReturning(text);
          const r = await pool.query(q, bindings);
          return { results: [] as T[], meta: { changes: r.rowCount ?? 0 } };
        },
      };
      return stmt;
    },

    /**
     * D1 batch：顺序执行一组已绑定语句。
     * SqlExecutor 无事务抽象，这里逐条执行（调用点写操作均幂等，用 ON CONFLICT）。
     * 返回每条语句的 results，形状对齐 D1 的 batch 返回值。
     */
    async batch<T = unknown>(statements: Array<{ _text: string; _bindings: unknown[] }>): Promise<T[]> {
      const out: T[] = [];
      for (const stmt of statements) {
        const r = await pool.query(withReturning(stmt._text), stmt._bindings);
        out.push(r.rows as T);
      }
      return out;
    },
  };
}

/** 写语句补 RETURNING 1，便于 node-postgres / postgres.js 都能拿到受影响行数。 */
function withReturning(text: string): string {
  const isMutation = /^\s*(UPDATE|INSERT|DELETE)/i.test(text);
  return isMutation && !/\bRETURNING\b/i.test(text)
    ? text.replace(/;\s*$/, "").trimEnd() + " RETURNING 1"
    : text;
}

function toPgPlaceholders(sql: string): string {
  let n = 0;
  let s = sql.replace(/\?/g, () => `$${++n}`);
  // SQLite 方言 INSERT OR IGNORE → PG ON CONFLICT DO NOTHING
  if (/INSERT\s+OR\s+IGNORE\s+INTO/i.test(s)) {
    s = s.replace(/INSERT\s+OR\s+IGNORE\s+INTO/i, 'INSERT INTO');
    s = s.replace(/;\s*$/, '').trimEnd() + ' ON CONFLICT DO NOTHING';
  }
  return s;
}
