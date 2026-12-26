import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveImageSpecKey, resolveTaskSpecKey, resolveVideoSpecKey } from "./latency-spec";

/**
 * 规格桶是「预计时长」p50/p95 的分桶键，一旦漂移，样本会被打散到不同桶，
 * 分位数失去统计意义。这里钉死用户定版的口径。
 */

test("张数 n 绝不进桶键：n 张是 n 个独立请求", () => {
  const one = resolveImageSpecKey({ width: 1024, height: 1024, n: 1 });
  const many = resolveImageSpecKey({ width: 1024, height: 1024, n: 10 });
  assert.equal(one, many);
  assert.equal(one, "p1024x1024");
});

test("显式宽高归一成精确像素", () => {
  assert.equal(resolveImageSpecKey({ width: 1536, height: 1024 }), "p1536x1024");
});

test("aspect_ratio 与 quality 归一成档位键", () => {
  assert.equal(resolveImageSpecKey({ aspect_ratio: "16:9" }), "a16:9");
  assert.equal(resolveImageSpecKey({ aspect_ratio: "16:9", quality: "HD" }), "a16:9@hd");
});

test("都没给时落到 default", () => {
  assert.equal(resolveImageSpecKey({}), "default");
  assert.equal(resolveImageSpecKey({ width: 0, height: 1024 }), "default");
});

test("非法 aspect_ratio 不污染键", () => {
  assert.equal(resolveImageSpecKey({ aspect_ratio: "wide" }), "default");
  assert.equal(resolveImageSpecKey({ aspect_ratio: "1:1; DROP" }), "default");
});

test("视频按时长档归一", () => {
  assert.equal(resolveVideoSpecKey({ width: 1280, height: 720, duration: 4 }), "p1280x720|d5");
  assert.equal(resolveVideoSpecKey({ width: 1280, height: 720, duration: 12 }), "p1280x720|d15");
  assert.equal(resolveVideoSpecKey({ width: 1280, height: 720 }), "p1280x720|d?");
});

test("非图片/视频类型不参与规格分桶", () => {
  assert.equal(resolveTaskSpecKey("audio", { width: 1024 }), "");
  assert.equal(resolveTaskSpecKey("image", { width: 512, height: 512 }), "p512x512");
});
