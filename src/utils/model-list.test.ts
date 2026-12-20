import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MODEL_LIST_KINDS,
  MODEL_LIST_KINDS,
  isModelListKind,
  normalizeModelListKinds,
  resolveModelListKinds
} from "./model-list.ts";
import type { ModelListKind } from "../types.ts";

test("模型列表展示种类：仅裸模型与模型组，聚合组不再是可选种类", () => {
  assert.deepEqual(MODEL_LIST_KINDS, ["model", "model_group"]);
  assert.deepEqual(DEFAULT_MODEL_LIST_KINDS, ["model_group"]);
  assert.equal(isModelListKind("model"), true);
  assert.equal(isModelListKind("model_group"), true);
  assert.equal(isModelListKind("aggregation"), false);
  assert.equal(isModelListKind("bogus"), false);
  assert.equal(isModelListKind(undefined), false);
  assert.equal(isModelListKind(null), false);
});

test("规范化：过滤非法项、去重并按固定顺序排列", () => {
  assert.deepEqual(normalizeModelListKinds(["model_group", "model", "model_group"]), ["model", "model_group"]);
  assert.deepEqual(normalizeModelListKinds(["aggregation", "model_group", "bogus", 1]), ["model_group"]);
  assert.deepEqual(normalizeModelListKinds("model"), []);
  assert.deepEqual(normalizeModelListKinds(undefined), []);
});

test("生效值：未配置、为空或仅含旧的聚合组选项时回退为仅模型组", () => {
  assert.deepEqual(resolveModelListKinds({}), ["model_group"]);
  assert.deepEqual(resolveModelListKinds({ model_list_kinds: [] }), ["model_group"]);
  // 兼容历史存储值：aggregation 被忽略
  assert.deepEqual(
    resolveModelListKinds({ model_list_kinds: ["aggregation"] as unknown as ModelListKind[] }),
    ["model_group"]
  );
  assert.deepEqual(
    resolveModelListKinds({ model_list_kinds: ["aggregation", "model"] as unknown as ModelListKind[] }),
    ["model"]
  );
  assert.deepEqual(resolveModelListKinds({ model_list_kinds: ["model_group", "model"] }), ["model", "model_group"]);
});
