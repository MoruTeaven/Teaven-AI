import type { Env } from "../types";

/**
 * 非 LLM 模型的耗时分位数（p50/p95）读取。
 *
 * 口径（用户定版）：
 * - 只统计**成功**样本：2xx 且带真实耗时。建单阶段的 202 记录是排队延迟、不是生成耗时，
 *   终态失败记录也不该污染「预计时长」，两者都排除。
 * - 两级桶 + 样本不足回退：
 *     l2 = 上游 + 模型 + 任务类型 + 规格桶（spec_key）
 *     l1 = 上游 + 模型 + 任务类型
 *   规格桶样本不足时回退 l1，保证 p95 不被个位数样本支配；l1 也不足则返回 null。
 * - 张数 n 不参与分桶：n 张 = n 个独立请求，各自排队并发处理。
 *
 * 实现取舍：分位数在 JS 侧算而不是 SQL 的 percentile_cont/窗口函数，
 * 因为同一段 SQL 要同时跑在 SQLite（本地/dev）与 PostgreSQL（生产）。
 */

/** 规格桶至少需要这么多样本，否则回退到上游+模型这一级。 */
export const MIN_SAMPLES_FOR_SPEC = 17;
/** 回退到上游+模型这一级时至少需要的样本数。 */
export const MIN_SAMPLES_FOR_MODEL = 5;
/** 统计窗口天数：太长的历史会掩盖上游近期劣化。 */
export const WINDOW_DAYS = 17;
/** 单次聚合最多扫描的样本行数，防止全表扫。 */
const MAX_SAMPLE_ROWS = 2000;
/** rollup 表里的数据超过这个年龄就不再采用，回退实时扫描。 */
export const ROLLUP_STALE_MS = 15 * 60 * 1000;

export type LatencyScope = "upstream_model_spec" | "upstream_model";

export interface LatencyEstimate {
  /** = p50，前端直接显示「预计时长」 */
  estimated_ms: number;
  p50_ms: number;
  p95_ms: number;
  sample_count: number;
  scope: LatencyScope;
  /** 数据窗口标识，前端可标注「近 N 天」 */
  source: string;
  updated_at: string;
}

export interface LatencyQuery {
  upstream_id?: string | null;
  model: string;
  /**
   * 参与统计的 endpoint 列表。
   * 异步任务有两处落库（建单 `/v1/async/...`、终态 `/v1/tasks`），必须一并纳入，
   * 否则只会统计到建单阶段的排队延迟。
   */
  endpoints: string[];
  spec_key?: string;
}

interface SampleRow {
  latency_ms: unknown;
  created_at: unknown;
}

interface Sample {
  latency_ms: number;
  created_at: string;
  spec_key: string;
  upstream_id: string;
}

/**
 * 取某「上游 + 模型 + 类型 (+ 规格)」的 p50/p95 估计。
 * 无足够样本时返回 null，调用方不下发 timing 字段。
 *
 * 数据来源两级：
 * 1. `model_latency_rollups`（定时聚合，见 latency-rollup.ts）——首选，读表即可；
 * 2. 表里没有新鲜数据时回退实时扫描 usage_records——保证刚上线/刚有流量时不缺数据。
 */
export async function getLatencyEstimate(env: Env, query: LatencyQuery): Promise<LatencyEstimate | null> {
  const model = query.model?.trim();
  if (!model) {
    return null;
  }

  const normalized: LatencyQuery = { ...query, model };
  return (await readRollupEstimate(env, normalized)) ?? (await computeLiveEstimate(env, normalized));
}

async function computeLiveEstimate(env: Env, query: LatencyQuery): Promise<LatencyEstimate | null> {
  const sinceMs = windowStartMs();
  // 一次取回该模型近窗样本，再在内存里按「指定上游 → 全部上游」两级回退：
  // fallback 路由与凭证轮换会让同一模型的样本分散在多个上游，死扣 upstream_id 会长期查不到。
  const all = (await loadSamples(env, query)).filter((row) => parseTime(row.created_at) >= sinceMs);
  if (all.length === 0) {
    return null;
  }

  const candidates: Array<{ rows: Sample[]; upstreamScoped: boolean }> = [];
  if (query.upstream_id) {
    candidates.push({ rows: all.filter((row) => row.upstream_id === query.upstream_id), upstreamScoped: true });
  }
  candidates.push({ rows: all, upstreamScoped: false });

  for (const { rows } of candidates) {
    if (rows.length === 0) {
      continue;
    }
    const withSpec = query.spec_key ? rows.filter((row) => row.spec_key === query.spec_key) : [];
    if (query.spec_key && withSpec.length >= MIN_SAMPLES_FOR_SPEC) {
      return buildEstimate(withSpec, "upstream_model_spec", "live_17d");
    }
    if (rows.length >= MIN_SAMPLES_FOR_MODEL) {
      return buildEstimate(rows, "upstream_model", "live_17d");
    }
  }
  return null;
}

function buildEstimate(
  rows: Array<{ latency_ms: number; created_at: string }>,
  scope: LatencyScope,
  source: string
): LatencyEstimate | null {
  const values = rows
    .map((row) => row.latency_ms)
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((left, right) => left - right);
  if (values.length === 0) {
    return null;
  }

  const p50 = quantile(values, 0.5);
  const updatedAt = rows.reduce((latest, row) => (row.created_at > latest ? row.created_at : latest), "");

  return {
    estimated_ms: p50,
    p50_ms: p50,
    p95_ms: quantile(values, 0.95),
    sample_count: values.length,
    scope,
    source,
    updated_at: updatedAt || new Date().toISOString()
  };
}

interface RollupBucket {
  level: "l1" | "l2";
  upstream_id: string;
  model: string;
  endpoint: string;
  spec_key: string;
  p50_ms: number;
  p95_ms: number;
  sample_count: number;
  computed_at: string;
}

/**
 * 从 rollup 表读估计值。表为空、未迁移、数据过期或端点不唯一时返回 null，
 * 由调用方回退实时扫描。
 */
async function readRollupEstimate(env: Env, query: LatencyQuery): Promise<LatencyEstimate | null> {
  if (!env.DB) {
    return null;
  }
  const endpoints = query.endpoints.filter(Boolean);
  // rollup 桶按端点拆分；多个端点无法在表里合并分位数，交给实时路径处理
  if (endpoints.length !== 1) {
    return null;
  }
  const endpoint = endpoints[0];
  const since = new Date(Date.now() - ROLLUP_STALE_MS).toISOString();

  let buckets: RollupBucket[];
  try {
    const result = await env.DB.prepare(
      "SELECT bucket_key, p50_ms, p95_ms, sample_count, computed_at FROM model_latency_rollups WHERE computed_at >= ?"
    ).bind(since).all<{
      bucket_key: unknown; p50_ms: unknown; p95_ms: unknown; sample_count: unknown; computed_at: unknown;
    }>();
    buckets = (result.results || []).map((row) => {
      const parsed = parseBucketKey(stringValue(row.bucket_key));
      return parsed
        ? {
            ...parsed,
            p50_ms: numberValue(row.p50_ms),
            p95_ms: numberValue(row.p95_ms),
            sample_count: numberValue(row.sample_count),
            computed_at: stringValue(row.computed_at)
          }
        : undefined;
    }).filter((bucket): bucket is RollupBucket => Boolean(bucket));
  } catch {
    // 表缺失（未迁移）或查询失败：回退实时路径
    return null;
  }

  const forModel = buckets.filter((bucket) => bucket.model === query.model && bucket.endpoint === endpoint);
  if (forModel.length === 0) {
    return null;
  }

  const candidates: RollupBucket[][] = [];
  if (query.upstream_id) {
    candidates.push(forModel.filter((bucket) => bucket.upstream_id === query.upstream_id));
  }
  candidates.push(forModel);

  for (const group of candidates) {
    if (group.length === 0) {
      continue;
    }
    if (query.spec_key) {
      const spec = group.find((bucket) =>
        bucket.level === "l2" && bucket.spec_key === query.spec_key && bucket.sample_count >= MIN_SAMPLES_FOR_SPEC
      );
      if (spec) {
        return estimateFromBucket(spec, "upstream_model_spec");
      }
    }
    const modelLevel = group.find((bucket) =>
      bucket.level === "l1" && bucket.sample_count >= MIN_SAMPLES_FOR_MODEL
    );
    if (modelLevel) {
      return estimateFromBucket(modelLevel, "upstream_model");
    }
  }
  return null;
}

function estimateFromBucket(bucket: RollupBucket, scope: LatencyScope): LatencyEstimate {
  return {
    estimated_ms: bucket.p50_ms,
    p50_ms: bucket.p50_ms,
    p95_ms: bucket.p95_ms,
    sample_count: bucket.sample_count,
    scope,
    source: `rollup_${WINDOW_DAYS}d`,
    updated_at: bucket.computed_at || new Date().toISOString()
  };
}

/** 解析 `l1|upstream|model|endpoint|` 或 `l2|upstream|model|endpoint|spec`；格式不对返回 null。 */
function parseBucketKey(key: string): Pick<RollupBucket, "level" | "upstream_id" | "model" | "endpoint" | "spec_key"> | null {
  const first = key.indexOf("|");
  const last = key.lastIndexOf("|");
  if (first <= 0 || last <= first) {
    return null;
  }
  const level = key.slice(0, first);
  if (level !== "l1" && level !== "l2") {
    return null;
  }
  const middle = key.slice(first + 1, last);
  const parts = middle.split("|");
  if (parts.length < 3) {
    return null;
  }
  const upstream_id = parts[0];
  const endpoint = parts[parts.length - 1];
  const model = parts.slice(1, parts.length - 1).join("|");
  return { level, upstream_id, model, endpoint, spec_key: key.slice(last + 1) };
}

/** 线性插值分位数（与 numpy 默认 linear 一致）。values 必须已升序。 */
export function quantile(sorted: number[], q: number): number {
  if (sorted.length === 1) {
    return Math.round(sorted[0]);
  }
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const weight = position - lower;
  const value = sorted[lower] + (sorted[upper] - sorted[lower]) * weight;
  return Math.round(value);
}

async function loadSamples(
  env: Env,
  query: LatencyQuery
): Promise<Sample[]> {
  if (!env.DB) {
    return [];
  }

  // 注意：created_at 在库里同时存在 ISO（写入端显式传）与 `YYYY-MM-DD HH:MM:SS`（列默认值）两种格式，
  // 字符串比较会漏掉后一种，所以窗口过滤放在 JS 侧按时间戳做。
  const endpoints = query.endpoints.filter(Boolean);
  if (endpoints.length === 0) {
    return [];
  }

  const where: string[] = [
    "model = ?",
    `endpoint IN (${endpoints.map(() => "?").join(", ")})`,
    "status_code >= 200",
    "status_code < 300",
    "latency_ms > 0",
    // 202 是异步建单的排队延迟，不代表生成耗时；它和终态成功样本同样算 2xx，必须单独排除
    "status_code <> 202"
  ];
  const bind: unknown[] = [query.model, ...endpoints];
  // upstream_id 不在这里过滤：调用方要做「指定上游 → 全部上游」回退，需先拿到全部样本

  const sql = `
    SELECT latency_ms, created_at, spec_key, upstream_id
    FROM usage_records
    WHERE ${where.join(" AND ")}
    ORDER BY created_at DESC
    LIMIT ?
  `;

  try {
    const result = await env.DB.prepare(sql).bind(...bind, MAX_SAMPLE_ROWS).all<SampleRow & { spec_key?: unknown; upstream_id?: unknown }>();
    return (result.results || [])
      .map((row) => ({
        latency_ms: numberValue(row.latency_ms),
        created_at: stringValue(row.created_at),
        spec_key: stringValue(row.spec_key),
        upstream_id: stringValue(row.upstream_id)
      }))
      .filter((row) => row.latency_ms > 0);
  } catch {
    // 表/列缺失（未迁移）时静默降级：不下发 timing，不影响主流程
    return [];
  }
}

function windowStartMs(): number {
  return Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000;
}

/** 兼容 ISO 与 `YYYY-MM-DD HH:MM:SS`（PG 列默认值）两种写法；不可解析返回 0。 */
export function parseTime(value: string): number {
  if (!value) {
    return 0;
  }
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)
    ? `${value.replace(" ", "T")}Z`
    : value;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function numberValue(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : 0;
}
