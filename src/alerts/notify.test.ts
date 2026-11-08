/**
 * notify.ts 去重逻辑自检 — node --test，无需数据库/网络。
 * 运行：node --experimental-strip-types --test src/alerts/notify.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { recordAlert } from "./notify.ts";

const T0 = 1_700_000_000_000; // 固定基准时间，避免依赖 Date.now

test("recordAlert: 同一键首次返回 true", () => {
  const key = `first-${Math.random()}`;
  assert.equal(recordAlert(key, T0), true);
});

test("recordAlert: 窗口内第二次返回 false（去重）", () => {
  const key = `dedup-${Math.random()}`;
  assert.equal(recordAlert(key, T0), true);
  // 7 分钟窗口内（少 1 秒）应被去重
  assert.equal(recordAlert(key, T0 + 7 * 60 * 1000 - 1000), false);
});

test("recordAlert: 超过窗口后再次返回 true", () => {
  const key = `expire-${Math.random()}`;
  assert.equal(recordAlert(key, T0), true);
  // 恰好超过 7 分钟窗口
  assert.equal(recordAlert(key, T0 + 7 * 60 * 1000 + 1), true);
});

test("recordAlert: 不同键互不影响", () => {
  const a = `indep-a-${Math.random()}`;
  const b = `indep-b-${Math.random()}`;
  assert.equal(recordAlert(a, T0), true);
  assert.equal(recordAlert(b, T0), true);
});
