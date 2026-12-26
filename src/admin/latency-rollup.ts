import type { Env } from "../types";
import { WINDOW_DAYS, parseTime, quantile } from "./latency-stats";

/**
 * 耗时分位数的定时聚合作业。
 *
 * 为什么需要：读取端原先每次请求都要扫一遍 usage_records（上限 2000 行）。
 * 样本量上来后这就是慢查询，因此定时把近窗样本聚合进 model_latency_rollups，
 * 读取端优先读表，表里没有新鲜数据时才实时兜底。
 *
 * 两种运行时都靠外部定时器驱动，本模块只提供「跑一次」：
 * - Node 自建形态：createTaskQueue 里的 setInterval
 * - celld / Workers 形态：scheduled handler（wrangler.json 的 triggers.crons）
 * 重算频率由 MIN_INTERVAL_MS 闸门保证，调用方多喊几次也不会重复计算。
 */

/** 两次重算之间的最小间隔；小于它就直接跳过。 */
const MIN_INTERVAL_MS = 5 * 60 * 1000;
/** 单次聚合最多读取的样本行数，防止把大表整表拉进内存。 */
const MAX_SAMPLE_ROWS = 50_000;

export interface RollupSample {
  latency_ms: number;
  created_at: string;
  upstream_id: string;
  model: string;
  endpoint: string;
  spec_key: string;
}

export interface RollupRow {
  bucket_key: string;
  p50_ms: number;
  p95_ms: number;
  sample_count: number;
}

/** 桶键：l1 是兜底层（上游+模型+端点），l2 再叠规格桶。 */
export function bucketKey(
  level: "l1" | "l2",
  upstreamId: string,
  model: string,
  endpoint: string,
  specKey: string
): string {
  return `${level}|${upstreamId}|${model}|${endpoint}|${specKey}`;
}

/**
 * 把样本按两级桶聚合成分位数行。
 * 同一批样本会同时产生 l1 与 l2 行：l1 用全部样本，l2 只用对应规格的样本。
 */
export function buildRollupRows(samples: RollupSample[]): RollupRow[] {
  const groups = new Map<string, number[]>();
  const push = (key: string, value: number) => {
    const list = groups.get(key);
    if (list) {
      list.push(value);
    } else {
      groups.set(key, [value]);
    }
  };

  for (const sample of samples) {
    if (!sample.model || !sample.endpoint) {
      continue;
    }
    if (!Number.isFinite(sample.latency_ms) || sample.latency_ms <= 0) {
      continue;
    }
    push(bucketKey("l1", sample.upstream_id, sample.model, sample.endpoint, ""), sample.latency_ms);
    if (sample.spec_key) {
      push(bucketKey("l2", sample.upstream_id, sample.model, sample.endpoint, sample.spec_key), sample.latency_ms);
    }
  }

  const rows: RollupRow[] = [];
  for (const [key, values] of groups) {
    values.sort((left, right) => left - right);
    rows.push({
      bucket_key: key,
      p50_ms: quantile(values, 0.5),
      p95_ms: quantile(values, 0.95),
      sample_count: values.length
    });
  }
  return rows;
}

/**
 * 跑一次聚合。返回写入的桶数；跳过或失败返回 0（失败只记日志，不影响主流程）。
 */
export async function runLatencyRollup(env: Env): Promise<number> {
  if (!env.DB) {
    return 0;
  }

  try {
    if (await isFresh(env)) {
      return 0;
    }

    const since = Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000;
    const samples = (await loadSamples(env)).filter((sample) => parseTime(sample.created_at) >= since);
    if (samples.length === 0) {
      // 没有样本时不写空表，也不刷新 computed_at：有流量后自然会重算
      return 0;
    }

    const rows = buildRollupRows(samples);
    if (rows.length === 0) {
      return 0;
    }

    const computedAt = new Date().toISOString();
    const statements = [env.DB.prepare("DELETE FROM model_latency_rollups")];
    for (const row of rows) {
      statements.push(
        env.DB.prepare(
          "INSERT INTO model_latency_rollups (bucket_key, p50_ms, p95_ms, sample_count, computed_at) VALUES (?, ?, ?, ?, ?)"
        ).bind(row.bucket_key, row.p50_ms, row.p95_ms, row.sample_count, computedAt)
      );
    }
    await env.DB.batch(statements);
    return rows.length;
  } catch (error) {
    console.error("[latency-rollup] run failed:", error);
    return 0;
  }
}

async function isFresh(env: Env): Promise<boolean> {
  try {
    const row = await env.DB!.prepare("SELECT MAX(computed_at) AS last FROM model_latency_rollups")
      .first<{ last?: unknown }>();
    const last = typeof row?.last === "string" ? Date.parse(row.last) : NaN;
    return Number.isFinite(last) && Date.now() - last < MIN_INTERVAL_MS;
  } catch {
    // 表还没建（未迁移）：当作不新鲜，让后续查询自然失败并记日志
    return false;
  }
}

async function loadSamples(env: Env): Promise<RollupSample[]> {
  const sql = `
    SELECT latency_ms, created_at, upstream_id, model, endpoint, spec_key
    FROM usage_records
    WHERE status_code >= 200
      AND status_code < 300
      AND status_code <> 202
      AND latency_ms > 0
    ORDER BY created_at DESC
    LIMIT ?
  `;

  const result = await env.DB!.prepare(sql).bind(MAX_SAMPLE_ROWS).all<{
    latency_ms: unknown; created_at: unknown; upstream_id: unknown;
    model: unknown; endpoint: unknown; spec_key: unknown;
  }>();

  return (result.results || []).map((row) => ({
    latency_ms: numberValue(row.latency_ms),
    created_at: stringValue(row.created_at),
    upstream_id: stringValue(row.upstream_id),
    model: stringValue(row.model),
    endpoint: stringValue(row.endpoint),
    spec_key: stringValue(row.spec_key)
  }));
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function numberValue(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : 0;
}
