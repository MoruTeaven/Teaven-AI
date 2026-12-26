import { processTask } from "../tasks/processor";
import { runLatencyRollup } from "../admin/latency-rollup";
import { createId } from "../utils/ids";
import type { SqlExecutor } from "./sql";
import type { Env, AsyncTaskQueueMessage } from "../types";

/**
 * Queue 兼容层：Workers Queue 的 send 适配到内存调度 + DB 兜底轮询。
 * - send({task_id}, {delaySeconds}) → setTimeout 延迟调 processTask
 * - setInterval 扫 async_tasks 找 next_poll_at 到期/queued 且 lease 过期的任务
 * - processTask 内部 claimTask（lease 互斥），并发调度安全
 *
 * ⚠️ Worker 运行时（celld）里 isolate 随时可能被回收，setInterval 不保证存活。
 *    因此单次扫描抽成 pollTaskQueue 导出，celld 侧改由 `scheduled` handler 驱动
 *    （配 wrangler.json 的 triggers.crons），不依赖常驻定时器。
 *
 * 只依赖 SqlExecutor，不关心底层是 node-postgres 还是 postgres.js。
 */
const POLL_INTERVAL_MS = 5000;
/**
 * 耗时 rollup 的检查间隔。作业内部有 5 分钟闸门，这里每分钟喊一次即可，
 * 保证不会因为闸门比定时器长而长期不重算。
 */
const ROLLUP_INTERVAL_MS = 60_000;
const POLL_BATCH = 20;
/** 并发处理上限：避免一次扫出 20 个任务就把 celld 的 PG 连接池打满。 */
const PROCESS_CONCURRENCY = 5;

/** 有界并发地处理任务 ID 列表。 */
async function processBounded(env: Env, ids: string[], concurrency: number): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, ids.length) }, async () => {
    while (cursor < ids.length) {
      const id = ids[cursor++];
      try {
        await processTask(env, id);
      } catch (err) {
        console.error(`[poller] processTask ${id} failed:`, err);
      }
    }
  });
  await Promise.all(workers);
}

/** 扫一轮到期任务。Node 形态由定时器调用，celld 形态由 scheduled handler 调用。 */
export async function pollTaskQueue(env: Env, pool: SqlExecutor): Promise<void> {
  try {
    const now = new Date().toISOString();
    const r = await pool.query(
      `SELECT id FROM async_tasks
       WHERE status IN ('queued','running')
         AND (next_poll_at IS NULL OR next_poll_at <= $1)
         AND (lease_expires_at IS NULL OR lease_expires_at < $1)
       LIMIT $2`,
      [now, POLL_BATCH]
    );
    await processBounded(
      env,
      r.rows.map((row) => row.id as string),
      PROCESS_CONCURRENCY
    );
  } catch (err) {
    console.error("[poller] scan failed:", err);
  }
}

export function createTaskQueue(env: Env, pool: SqlExecutor) {
  const owner = createId("poller");
  void owner;
  const queue = {
    send(message: AsyncTaskQueueMessage, options?: { delaySeconds?: number }) {
      const delay = options?.delaySeconds ?? 0;
      // Return the promise so callers can await a single, non-racing dispatch.
      const run = () =>
        processTask(env, message.task_id).catch((err) => {
          console.error(`[queue] processTask ${message.task_id} failed:`, err);
        });
      if (delay > 0) setTimeout(run, delay * 1000);
      // delay<=0 hands the promise back. Two competing dispatchers would race on
      // claimTask; the loser returns at once, the HTTP response goes out and the
      // winner gets recycled with the isolate, leaving the task to wait for its lease.
      else return run();
    },
  };
  const timer = setInterval(() => {
    void pollTaskQueue(env, pool);
  }, POLL_INTERVAL_MS);
  timer.unref?.();
  const rollupTimer = setInterval(() => {
    void runLatencyRollup(env);
  }, ROLLUP_INTERVAL_MS);
  rollupTimer.unref?.();
  return queue;
}
