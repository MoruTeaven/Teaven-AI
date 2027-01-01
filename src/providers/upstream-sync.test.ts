/**
 * 上游模型信息同步（价格 / 上下文长度）回归测试。
 *
 * 运行方式：
 *   npx esbuild src/providers/upstream-sync.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/upstream-sync.test.mjs
 *   node --test <tmp>/upstream-sync.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveUpstreamSyncedFields } from "./upstream-sync.ts";

test("OpenRouter pricing：每 token 价格换算为每 1M token", () => {
  const fields = resolveUpstreamSyncedFields({
    pricing: { prompt: "0.0000025", completion: "0.00001", input_cache_read: "0.00000125" },
    context_length: 128000
  });
  assert.equal(fields.context_length, 128000);
  assert.equal(fields.input_price, "2.5");
  assert.equal(fields.output_price, "10");
  assert.equal(fields.cache_price, "1.25");
  assert.equal(fields.price_unit, "per_1m_tokens");
});

test("免费模型（价格 0）与仅按次计费（pricing.request）", () => {
  const free = resolveUpstreamSyncedFields({ pricing: { prompt: "0", completion: "0" } });
  assert.equal(free.input_price, "0");
  assert.equal(free.output_price, "0");
  assert.equal(free.price_unit, "per_1m_tokens");

  const perCall = resolveUpstreamSyncedFields({ pricing: { request: "0.1" } });
  assert.equal(perCall.input_price, "0.1");
  assert.equal(perCall.output_price, "0.1");
  assert.equal(perCall.price_unit, "per_call");
});

test("网关原生价格字段原样采用", () => {
  const fields = resolveUpstreamSyncedFields({
    input_price: "2",
    output_price: "8",
    cache_price: "0.5",
    price_unit: "per_1m_tokens"
  });
  assert.equal(fields.input_price, "2");
  assert.equal(fields.output_price, "8");
  assert.equal(fields.cache_price, "0.5");
  assert.equal(fields.price_unit, "per_1m_tokens");
});

test("上下文长度兼容常见字段名，缺失时返回空对象", () => {
  assert.equal(resolveUpstreamSyncedFields({ context_window: 32768 }).context_length, 32768);
  assert.equal(resolveUpstreamSyncedFields({ max_context_length: 65536 }).context_length, 65536);
  assert.equal(resolveUpstreamSyncedFields({ top_provider: { context_length: 200000 } }).context_length, 200000);
  assert.deepEqual(resolveUpstreamSyncedFields({}), {});
});
