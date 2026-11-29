/**
 * custom-fields.ts 合并逻辑回归测试。
 *
 * 运行方式：
 *   npx esbuild src/providers/custom-fields.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/custom-fields.test.mjs
 *   node --test <tmp>/custom-fields.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeCustomFields, PROTECTED_CUSTOM_FIELDS } from "./custom-fields.ts";

test("上游级与模型级字段都注入，模型级覆盖上游级", () => {
  const merged = mergeCustomFields(
    { model: "alias", messages: [], stream: false },
    { app_id: "upstream-app", appId: "upstream" },
    { appId: "model-app", enable_thinking: true }
  );
  assert.equal(merged.app_id, "upstream-app");
  assert.equal(merged.appId, "model-app");
  assert.equal(merged.enable_thinking, true);
});

test("用户请求中的同名字段优先于配置值", () => {
  const merged = mergeCustomFields(
    { model: "alias", messages: [], temperature: 0.7 },
    { temperature: 0.1, top_p: 0.9 },
    { temperature: 0.3 }
  );
  assert.equal(merged.temperature, 0.7);
  assert.equal(merged.top_p, 0.9);
});

test("受保护字段不会被配置注入", () => {
  for (const field of PROTECTED_CUSTOM_FIELDS) {
    const request: Record<string, unknown> = { model: "user-model", messages: ["m"], stream: true };
    const merged = mergeCustomFields(
      request,
      { [field]: "upstream-injected" },
      { [field]: "model-injected" }
    );
    assert.deepEqual(merged[field], request[field], `${field} 应保持用户请求的值`);
  }
});

test("未配置自定义字段时保持请求原样", () => {
  const request = { model: "alias", messages: [{ role: "user", content: "hi" }], stream: false, temperature: 0.5 };
  assert.deepEqual(mergeCustomFields(request), request);
});

test("空对象配置不会添加任何字段", () => {
  const request = { model: "alias", messages: [] };
  assert.deepEqual(mergeCustomFields(request, {}, {}), request);
});
