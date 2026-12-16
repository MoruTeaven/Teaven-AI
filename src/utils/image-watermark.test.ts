/**
 * image-watermark.ts 注入逻辑回归测试。
 *
 * 运行方式：
 *   npx esbuild src/utils/image-watermark.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/image-watermark.test.mjs
 *   node --test <tmp>/image-watermark.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyWatermarkConfig } from "./image-watermark.ts";

test("模型未配置 watermark 时默认注入 false（默认关闭）", () => {
  const result = applyWatermarkConfig({ model: "gpt-image", prompt: "cat" }, {});
  assert.equal(result.watermark, false);
});

test("模型配置 watermark=false 时注入 false", () => {
  const result = applyWatermarkConfig({ prompt: "cat" }, { watermark: false });
  assert.equal(result.watermark, false);
});

test("模型显式配置 watermark=true 时注入 true", () => {
  const result = applyWatermarkConfig({ prompt: "cat" }, { watermark: true });
  assert.equal(result.watermark, true);
});

test("用户显式传 watermark=true 时优先于模型配置 false", () => {
  const result = applyWatermarkConfig({ prompt: "cat", watermark: true }, { watermark: false });
  assert.equal(result.watermark, true);
});

test("用户显式传 watermark=false 时也优先于模型配置 true", () => {
  const result = applyWatermarkConfig({ prompt: "cat", watermark: false }, { watermark: true });
  assert.equal(result.watermark, false);
});

test("不修改原请求对象", () => {
  const original = { prompt: "cat" };
  applyWatermarkConfig(original, { watermark: true });
  assert.equal("watermark" in original, false);
});
