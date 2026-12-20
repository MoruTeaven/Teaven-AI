import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MODEL_LIST_KINDS,
  MODEL_LIST_KINDS,
  isModelListKind,
  normalizeModelListKinds,
  resolveModelGroupListKind,
  resolveModelListKinds
} from "./model-list.ts";

test("模型列表展示种类：常量与合法性判断", () => {
  assert.deepEqual(MODEL_LIST_KINDS, ["model", "model_group", "aggregation"]);
  assert.deepEqual(DEFAULT_MODEL_LIST_KINDS, ["model_group"]);
  assert.equal(isModelListKind("model"), true);
  assert.equal(isModelListKind("model_group"), true);
  assert.equal(isModelListKind("aggregation"), true);
  assert.equal(isModelListKind("bogus"), false);
  assert.equal(isModelListKind(undefined), false);
  assert.equal(isModelListKind(null), false);
});

test("规范化：过滤非法项、去重并按固定顺序排列", () => {
  assert.deepEqual(normalizeModelListKinds(["aggregation", "model", "aggregation"]), ["model", "aggregation"]);
  assert.deepEqual(normalizeModelListKinds(["bogus", "model_group", 1]), ["model_group"]);
  assert.deepEqual(normalizeModelListKinds("model"), []);
  assert.deepEqual(normalizeModelListKinds(undefined), []);
});

test("生效值：未配置或为空时回退为仅模型组", () => {
  assert.deepEqual(resolveModelListKinds({}), ["model_group"]);
  assert.deepEqual(resolveModelListKinds({ model_list_kinds: [] }), ["model_group"]);
  assert.deepEqual(resolveModelListKinds({ model_list_kinds: ["aggregation", "model"] }), ["model", "aggregation"]);
});

test("分组展示种类：kind 缺省视为模型组", () => {
  assert.equal(resolveModelGroupListKind({}), "model_group");
  assert.equal(resolveModelGroupListKind({ kind: "model_group" }), "model_group");
  assert.equal(resolveModelGroupListKind({ kind: "aggregation" }), "aggregation");
});
