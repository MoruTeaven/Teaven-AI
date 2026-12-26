import { test } from "node:test";
import assert from "node:assert/strict";
import { taskTotalDurationMs } from "./duration";

/**
 * 回归：异步任务落库的 latency_ms 必须是「建单 → 终态」的总时长，
 * 不能是单轮轮询耗时（processor 每轮都会重新计算 startedAt）。
 *
 * 直接引用真实实现，防止有人把它改回 Date.now() - startedAt。
 */

test("latency_ms 取建单到终态的总时长，而非单轮轮询耗时", () => {
  // 任务跨了多轮轮询：建单 10:00，终态 10:02，本轮轮询只花了 300ms
  const pollElapsedMs = 300;
  const total = taskTotalDurationMs(
    { created_at: "2026-12-26T02:00:00.000Z", completed_at: "2026-12-26T02:02:00.000Z" },
    pollElapsedMs
  );
  assert.equal(total, 120_000);
  assert.notEqual(total, pollElapsedMs);
  assert.ok(total > pollElapsedMs, "总时长必须大于单轮轮询耗时");
});

test("时间戳缺失或倒序时回退到本轮耗时，不写负数/NaN", () => {
  assert.equal(taskTotalDurationMs({ created_at: "2026-12-26T02:02:00.000Z", completed_at: "2026-12-26T02:00:00.000Z" }, 500), 500);
  assert.equal(taskTotalDurationMs({}, 700), 700);
  assert.equal(taskTotalDurationMs({ created_at: "not-a-date", completed_at: "also-bad" }, 42), 42);
});
