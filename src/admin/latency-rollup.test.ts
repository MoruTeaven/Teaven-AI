import { test } from "node:test";
import assert from "node:assert/strict";
import { bucketKey, buildRollupRows, type RollupSample } from "./latency-rollup";

/**
 * rollup 桶是「预计时长」的唯一数据来源，键形状一旦漂移，
 * 读取端 parseBucketKey 会对不上、timing 直接消失。这里钉死键与分位数口径。
 */

function sample(overrides: Partial<RollupSample> = {}): RollupSample {
  return {
    latency_ms: 1000,
    created_at: "2026-12-26T00:00:00.000Z",
    upstream_id: "up1",
    model: "openai/gpt-image-1",
    endpoint: "/v1/images/generations",
    spec_key: "p1024x1024",
    ...overrides
  };
}

test("同一批样本同时产出 l1 兜底行与 l2 规格行", () => {
  const rows = buildRollupRows([sample(), sample({ latency_ms: 3000 })]);
  const keys = rows.map((row) => row.bucket_key).sort();
  assert.deepEqual(keys, [
    bucketKey("l1", "up1", "openai/gpt-image-1", "/v1/images/generations", ""),
    bucketKey("l2", "up1", "openai/gpt-image-1", "/v1/images/generations", "p1024x1024")
  ].sort());
});

test("l1 用全部样本，l2 只用对应规格的样本", () => {
  const rows = buildRollupRows([
    sample({ latency_ms: 1000, spec_key: "p1024x1024" }),
    sample({ latency_ms: 2000, spec_key: "p1024x1024" }),
    sample({ latency_ms: 9000, spec_key: "p2048x2048" })
  ]);
  const l1 = rows.find((row) => row.bucket_key.startsWith("l1|"));
  const l2 = rows.find((row) => row.bucket_key.endsWith("|p1024x1024"));
  assert.equal(l1?.sample_count, 3);
  assert.equal(l2?.sample_count, 2);
  assert.equal(l2?.p95_ms, 1950, "p95 只受同规格样本影响");
});

test("不同规格被拆成不同的 l2 桶", () => {
  const rows = buildRollupRows([
    sample({ spec_key: "p1024x1024" }),
    sample({ spec_key: "a16:9@hd" })
  ]);
  const l2 = rows.filter((row) => row.bucket_key.startsWith("l2|"));
  assert.equal(l2.length, 2);
});

test("spec_key 为空时只产 l1 行，不产生 l2 空规格行", () => {
  const rows = buildRollupRows([sample({ spec_key: "" })]);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].bucket_key.startsWith("l1|"));
});

test("无效样本被丢弃，不污染分位数", () => {
  const rows = buildRollupRows([
    sample({ latency_ms: 0 }),
    sample({ latency_ms: Number.NaN }),
    sample({ latency_ms: 1000 }),
    sample({ model: "" })
  ]);
  const l1 = rows.find((row) => row.bucket_key.startsWith("l1|"));
  assert.equal(l1?.sample_count, 1);
});

test("p50/p95 与 quantile 口径一致", () => {
  const values = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000];
  const rows = buildRollupRows(values.map((latency_ms) => sample({ latency_ms })));
  const l2 = rows.find((row) => row.bucket_key.startsWith("l2|"));
  assert.equal(l2?.p50_ms, 550);
  assert.equal(l2?.sample_count, 10);
});
