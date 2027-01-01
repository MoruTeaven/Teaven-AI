import { test } from "node:test";
import assert from "node:assert/strict";
import type { GatewayConfig } from "../types.ts";
import { buildAccountModels } from "./model-catalog.ts";

const CONFIG: GatewayConfig = {
  upstreams: [
    {
      id: "up1",
      name: "U1",
      plugin_id: "openai-compatible",
      base_url: "https://example.com/v1",
      credential_id: "env:TEST_KEY",
      status: "active",
      models: [
        {
          alias: "m-a",
          provider_model: "m-a",
          modality: "llm",
          supports_stream: true,
          input_price: "2",
          output_price: "8",
          cache_price: "0.5",
          price_unit: "per_1m_tokens",
          status: "active"
        },
        { alias: "m-r", provider_model: "m-r", modality: "llm", supports_stream: true, reasoning_type: "reasoning", status: "active" },
        { alias: "m-hidden", provider_model: "m-hidden", modality: "llm", status: "hidden" },
        {
          alias: "m-img",
          provider_model: "m-img",
          modality: "image_generation",
          supports_async: true,
          price: "0.02",
          price_unit: "per_call",
          status: "active"
        }
      ]
    }
  ],
  model_groups: [
    {
      alias: "tier:std",
      modality: "llm",
      status: "active",
      input_price: "1.5",
      output_price: "6",
      members: [{ alias: "m-a" }, { alias: "m-r" }]
    },
    {
      alias: "agg:text",
      modality: "llm",
      status: "active",
      kind: "aggregation",
      members: [{ alias: "tier:std" }, { alias: "m-a" }]
    },
    {
      alias: "tier:old",
      modality: "llm",
      status: "disabled",
      members: [{ alias: "m-a" }]
    }
  ]
};

test("用户中心模型列表：只展示勾选的种类并跳过隐藏/停用模型", () => {
  const onlyGroups = buildAccountModels(CONFIG, ["model_group"]);
  assert.deepEqual(onlyGroups.map((item) => item.id), ["tier:std"]);

  const all = buildAccountModels(CONFIG, ["model", "model_group"]);
  assert.deepEqual(all.map((item) => item.id), ["m-a", "m-img", "m-r", "tier:std"]);

  const bareReasoning = all.find((item) => item.id === "m-r");
  assert.equal(bareReasoning?.kind, "model");
  assert.equal(bareReasoning?.reasoning_type, "reasoning");
  assert.equal(bareReasoning?.supports_stream, true);
  assert.equal(bareReasoning?.supports_async, false);

  const bareImage = all.find((item) => item.id === "m-img");
  assert.equal(bareImage?.image_mode, "both");
  assert.equal(bareImage?.supports_stream, false);
  assert.deepEqual(bareImage?.architecture, {
    modality: "text->image",
    input_modalities: ["text"],
    output_modalities: ["image"]
  });
  // 旧版单一 price 兼容为输入/输出同价
  assert.deepEqual(bareImage?.prices, {
    input_price: "0.02",
    output_price: "0.02",
    cache_price: null,
    price_unit: "per_call",
    price_timezone: null,
    price_time_rules: null,
    price_tiers: null
  });
  // 未配置价格的模型三档均为 null
  assert.deepEqual(bareReasoning?.prices, {
    input_price: null,
    output_price: null,
    cache_price: null,
    price_unit: null,
    price_timezone: null,
    price_time_rules: null,
    price_tiers: null
  });

  const modelGroup = all.find((item) => item.id === "tier:std");
  assert.deepEqual(modelGroup?.prices, {
    input_price: "1.5",
    output_price: "6",
    cache_price: null,
    price_unit: null,
    price_timezone: null,
    price_time_rules: null,
    price_tiers: null
  });

  // 聚合组不再出现在模型列表中
  assert.equal(all.some((item) => item.id === "agg:text"), false);
  // 已停用的模型组不展示；隐藏的裸模型不展示
  assert.equal(all.some((item) => item.id === "m-hidden" || item.id === "tier:old"), false);
});

test("用户中心模型列表：按用户启用白名单标记 enabled", () => {
  const models = buildAccountModels(CONFIG, ["model", "model_group"], ["m-a", "tier:std"]);
  assert.deepEqual(
    models.map((item) => [item.id, item.enabled]),
    [
      ["m-a", true],
      ["m-img", false],
      ["m-r", false],
      ["tier:std", true]
    ]
  );
  assert.equal(models.some((item) => item.id === "agg:text"), false);
});
