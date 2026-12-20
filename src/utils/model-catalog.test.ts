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
        { alias: "m-a", provider_model: "m-a", modality: "text", supports_stream: true, status: "active" },
        { alias: "m-r", provider_model: "m-r", modality: "text", supports_stream: true, reasoning_type: "reasoning", status: "active" },
        { alias: "m-hidden", provider_model: "m-hidden", modality: "text", status: "hidden" },
        { alias: "m-img", provider_model: "m-img", modality: "image", supports_async: true, status: "active" }
      ]
    }
  ],
  model_groups: [
    {
      alias: "tier:std",
      modality: "text",
      status: "active",
      members: [{ alias: "m-a" }, { alias: "m-r" }]
    },
    {
      alias: "agg:text",
      modality: "text",
      status: "active",
      kind: "aggregation",
      members: [{ alias: "tier:std" }, { alias: "m-a" }]
    },
    {
      alias: "tier:old",
      modality: "text",
      status: "disabled",
      members: [{ alias: "m-a" }]
    }
  ]
};

test("用户中心模型列表：只展示勾选的种类并跳过隐藏/停用模型", () => {
  const onlyGroups = buildAccountModels(CONFIG, ["model_group"]);
  assert.deepEqual(onlyGroups.map((item) => item.id), ["tier:std"]);

  const all = buildAccountModels(CONFIG, ["model", "model_group", "aggregation"]);
  assert.deepEqual(all.map((item) => item.id), ["m-a", "m-img", "m-r", "tier:std", "agg:text"]);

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

  // 聚合组通过成员模型组递归得到推理链能力
  const aggregation = all.find((item) => item.id === "agg:text");
  assert.equal(aggregation?.kind, "aggregation");
  assert.equal(aggregation?.reasoning_type, "reasoning");
  assert.equal(aggregation?.supports_stream, true);
  assert.equal(aggregation?.architecture.modality, "text->text");

  assert.equal(all.some((item) => item.id === "m-hidden" || item.id === "tier:old"), false);
});

test("用户中心模型列表：按用户启用白名单标记 enabled", () => {
  const models = buildAccountModels(CONFIG, ["model", "aggregation"], ["m-a", "agg:text"]);
  assert.deepEqual(
    models.map((item) => [item.id, item.enabled]),
    [
      ["m-a", true],
      ["m-img", false],
      ["m-r", false],
      ["agg:text", true]
    ]
  );
});
