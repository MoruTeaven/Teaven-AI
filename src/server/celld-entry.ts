import postgres from "postgres";
import gateway from "../index";
import { createPostgresExecutor } from "../adapters/sql";
import { pollTaskQueue } from "../adapters/task-queue";
import { runLatencyRollup } from "../admin/latency-rollup";
import { buildEnv } from "./env-factory";
import { handleInternalPoll, isInternalPollRequest } from "./internal-poll";
import { setDrainKicker } from "../tasks/processor";
import { createR2S3 } from "../adapters/r2-s3";
import type { Env } from "../types";
import type { AsyncTaskQueueMessage } from "../types";

/**
 * celld / Workers 形态入口（**迁移目标形态**）。
 *
 * 与 node-entry.ts 的唯一差别是「东西从哪来」，业务逻辑（src/index.ts 及全部
 * 路由）完全共用：
 * - PG：postgres.js（**不是 node-postgres**）。celld 的 Node 兼容是 Partial，
 *   未实现 node:net / node:tls，而 `pg` 靠这两个模块建连接。postgres.js 的包
 *   exports 带 `"workerd": "./cf/src/index.js"` 条件导出，该构建用 polyfill 把
 *   net.Socket / tls.connect 换成 Workers 原生 TCP socket。import 时写裸包名，
 *   打包器按 conditions 自动选中 workerd 构建。
 * - FILES：直接用 celld 原生 R2 绑定（wrangler.json 的 r2_buckets）。
 *
 * ⚠️ 两处上线前必须确认：
 * 1. FILES 换成原生 R2 绑定后，**业务文件会落到 celld 的对象存储**，而不是当前的
 *    Cloudflare R2。存量文件如何迁移、是否接受这个存储归属变更，需先定案。
 * 2. PG 口令必须走 celld secret，绝不能写进 wrangler.json（PoC 阶段曾明文写过）。
 *
 * ⚠️ 定时轮询：Worker isolate 随时可能被回收，setInterval 不保证存活。
 *    因此不靠常驻定时器，改由 `scheduled` handler 驱动（配 wrangler.json 的
 *    triggers.crons），每次触发扫一轮到期任务。
 */

type Bindings = Record<string, unknown> & {
  /** celld 原生 R2 绑定。 */
  FILES?: unknown;
  PG_HOST?: string;
  PG_PORT?: string;
  PG_DATABASE?: string;
  PG_USER?: string;
  PG_PASSWORD?: string;
  /** 连接池大小，默认 7；内存吃紧可调小 */
  PG_POOL_MAX?: string;
  /** 空闲连接回收秒数，默认 20，必须明显小于 HAProxy/Patroni 空闲超时 */
  PG_IDLE_TIMEOUT?: string;
};

const SCALAR_VARS = [
  "AUTH_MODE",
  "ADMIN_TOKEN",
  "USER_CENTER_TOKEN",
  "DEV_API_KEY",
  "MODEL_CONFIG_JSON",
  "PROVIDER_SECRET_ALLOWLIST",
  "ALLOW_INLINE_PROVIDER_CREDENTIALS",
  "OPENAI_COMPATIBLE_API_KEY",
  "OPENAI_COMPATIBLE_BASE_URL",
  "OPENAI_COMPATIBLE_DEFAULT_MODEL",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "FILES_PUBLIC_BASE_URL",
  "API_ORIGIN",
  "FILES_S3_ENDPOINT",
  "FILES_S3_REGION",
  "FILES_S3_BUCKET",
  "FILES_S3_ACCESS_KEY_ID",
  "FILES_S3_SECRET_ACCESS_KEY",
  "WEBHOOK_SECRET",
] as const;

/** 每 isolate 一份：连接池与适配器都要复用，不能每次请求重建。 */
let cachedSql: ReturnType<typeof postgres> | null = null;
let cachedEnv: Env | null = null;
/** 记录 bindings，供 onStale 之后重建连接池使用（同一 isolate 内恒定）。 */
let currentBindings: Bindings | null = null;

function newSql(bindings: Bindings) {
  return postgres({
    host: bindings.PG_HOST ?? "127.0.0.1",
    port: Number(bindings.PG_PORT ?? 5432),
    database: bindings.PG_DATABASE ?? "postgres",
    user: bindings.PG_USER ?? "postgres",
    password: bindings.PG_PASSWORD ?? "",
    // admin 后台一次并发 7 个请求 + 任务轮询共用同一池，池太小会排队并放大
    // 连接被 HAProxy 销毁的概率；保持 10，内存吃紧可经 PG_POOL_MAX 调小。
    max: Number(bindings.PG_POOL_MAX ?? 10),
    // ── 连接健康：修复间歇性 500「socket is closed」 ──
    // HAProxy/Patroni 与 celld isolate 回收都会关闭空闲连接，而 postgres.js
    // 默认 idle_timeout=null（客户端永不主动回收），会复用已死的 socket。
    // 让客户端先于中间层回收空闲连接，配合 sql.ts 的超时+重建池重试彻底消除。
    idle_timeout: Number(bindings.PG_IDLE_TIMEOUT ?? 20), // 秒，明显短于中间层空闲超时
    connect_timeout: 10,
    max_lifetime: 600,
  });
}

/** 供 executor 每次查询取用（无参，绑定已缓存在 currentBindings）。 */
function getSql(): ReturnType<typeof postgres> {
  if (!cachedSql) cachedSql = newSql(currentBindings ?? {});
  return cachedSql;
}

/**
 * stale 连接/查询超时时丢弃整池引用，下次查询会建全新连接。
 * 不 end 旧池：在途查询仍持有旧池引用，强制 end 会打断它们导致挂起；GC 回收即可。
 */
function resetSql(): void {
  cachedSql = null;
}

function getEnv(bindings: Bindings): Env {
  if (cachedEnv) return cachedEnv;
  currentBindings = bindings;

  const vars: Record<string, string | undefined> = {};
  for (const key of SCALAR_VARS) {
    const value = bindings[key];
    if (typeof value === "string") vars[key] = value;
  }

  // 三分离：业务文件优先走独立 S3 桶（不落 celld fleet），未配置时回退 celld 原生 R2 绑定。
  let files: unknown;
  if (vars.FILES_S3_BUCKET && vars.FILES_S3_ENDPOINT) {
    files = createR2S3({
      endpoint: vars.FILES_S3_ENDPOINT,
      bucket: vars.FILES_S3_BUCKET,
      region: vars.FILES_S3_REGION || "us-east-1",
      accessKeyId: vars.FILES_S3_ACCESS_KEY_ID ?? "",
      secretAccessKey: vars.FILES_S3_SECRET_ACCESS_KEY ?? "",
    });
  } else {
    if (!bindings.FILES) {
      throw new Error("缺少 FILES 绑定：请在 wrangler.json 的 r2_buckets 中声明");
    }
    files = bindings.FILES;
  }

  cachedEnv = buildEnv({
    executor: createPostgresExecutor(getSql, resetSql),
    files,
    vars,
  });
  return cachedEnv;
}

export default {
  async fetch(request: Request, bindings: Bindings): Promise<Response> {
    // Wire the post-completion drain kicker to the queue poller for this isolate.
    setDrainKicker(() => {
      void pollTaskQueue(getEnv(bindings), createPostgresExecutor(getSql, resetSql));
    });
    if (isInternalPollRequest(request)) {
      return handleInternalPoll(request, getEnv(bindings), createPostgresExecutor(getSql, resetSql));
    }
    return gateway.fetch(request, getEnv(bindings));
  },

  async queue(batch: MessageBatch<AsyncTaskQueueMessage>, bindings: Bindings): Promise<void> {
    return gateway.queue(batch, getEnv(bindings));
  },

  /**
   * 定时扫一轮到期任务。轮询间隔见 wrangler.json 的 triggers.crons
   * （对应 Node 形态的 POLL_INTERVAL_MS = 5000，取整到 1 分钟）。
   */
  async scheduled(_event: unknown, bindings: Bindings): Promise<void> {
    // CF Worker 形态没有 PG 绑定，同一份配置被 CF 侧触发时静默跳过
    if (!bindings.PG_HOST) return;
    const env = getEnv(bindings);
    await pollTaskQueue(env, createPostgresExecutor(getSql, resetSql));
    // 耗时分位数聚合：内部有 5 分钟闸门，每分钟被触发也不会重复计算
    await runLatencyRollup(env);
  },
};
