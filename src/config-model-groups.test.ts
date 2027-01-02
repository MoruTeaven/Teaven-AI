/**
 * 模型解析语义回归测试：
 * - 模型组响应 model 返回组别名；
 * - 聚合组可聚合模型组或裸模型，不返回自身别名；
 * - 聚合组返回具体模型名（裸模型成员）或模型组别名（模型组员）；
 * - 校验拒绝模型组引用模型组、聚合组引用聚合组。
 *
 * 运行方式：
 *   npx esbuild src/config-model-groups.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/config-model-groups.test.mjs
 *   node --test <tmp>/config-model-groups.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  listModels,
  normalizeGatewayConfig,
  resolveExposedModelName,
  resolvePublicModelAlias,
  selectRouteForResolved,
  validateGatewayConfig
} from "./config.ts";
import type { GatewayConfig } from "./types.ts";

const config: GatewayConfig = {
  upstreams: [
    {
      id: "up1",
      plugin_id: "openai-compatible",
      status: "active",
      models: [
        { alias: "up1/gpt-4o", provider_model: "gpt-4o", modality: "llm", status: "active" },
        { alias: "up1/claude", provider_model: "claude", modality: "llm", status: "active" }
      ]
    },
    {
      id: "up2",
      plugin_id: "openai-compatible",
      status: "active",
      models: [{ alias: "up2/gpt-4o", provider_model: "gpt-4o", modality: "llm", status: "active" }]
    }
  ],
  model_groups: [
    {
      alias: "tier:advanced",
      modality: "llm",
      status: "active",
      members: [{ alias: "up1/gpt-4o" }, { alias: "up1/claude" }]
    },
    {
      alias: "pool",
      modality: "llm",
      status: "active",
      kind: "aggregation",
      members: [{ alias: "tier:advanced" }, { alias: "up2/gpt-4o" }]
    }
  ]
};

test("配置校验：聚合组可聚合模型组与裸模型", () => {
  assert.doesNotThrow(() => validateGatewayConfig(config));
});

test("配置归一：旧版媒体模态自动迁移为能力模态", () => {
  const legacy = {
    upstreams: [
      {
        id: "up-legacy",
        plugin_id: "openai-compatible",
        models: [
          { alias: "old-text", provider_model: "gpt", modality: "text" },
          { alias: "old-image", provider_model: "img", modality: "image" },
          { alias: "old-video", provider_model: "vid", modality: "video" },
          { alias: "old-asr", provider_model: "whisper", modality: "audio", input_types: ["audio"], output_types: ["text"] },
          { alias: "old-tts", provider_model: "tts", modality: "audio", input_types: ["text"], output_types: ["audio"] }
        ]
      }
    ],
    model_groups: [{ alias: "old-group", modality: "text", members: [{ alias: "old-text" }] }]
  } as unknown as GatewayConfig;
  const normalized = normalizeGatewayConfig(legacy);
  const modalities = normalized.upstreams[0].models.map((model) => model.modality);
  assert.deepEqual(modalities, ["llm", "image_generation", "video_generation", "asr", "tts"]);
  assert.equal(normalized.model_groups?.[0]?.modality, "llm");
  assert.doesNotThrow(() => validateGatewayConfig(legacy));
});

test("模型组：解析到裸模型成员，model 返回组别名", () => {
  const resolved = resolvePublicModelAlias(config, "tier:advanced");
  assert.ok(resolved);
  assert.ok(["up1/gpt-4o", "up1/claude"].includes(resolved.resolvedAlias));
  assert.equal(
    resolveExposedModelName(config, "tier:advanced", resolved.resolvedAlias, resolved.resolvedAlias),
    "tier:advanced"
  );
});

test("聚合组：命中裸模型成员时返回具体模型名，不返回聚合组名", () => {
  assert.equal(resolveExposedModelName(config, "pool", "up2/gpt-4o", "up2/gpt-4o"), "up2/gpt-4o");
});

test("聚合组：命中模型组成员时返回该模型组别名", () => {
  assert.equal(resolveExposedModelName(config, "pool", "up1/claude", "up1/claude"), "tier:advanced");
});

test("聚合组：解析结果只能是裸模型 alias", () => {
  for (let i = 0; i < 20; i++) {
    const resolved = resolvePublicModelAlias(config, "pool");
    assert.ok(resolved);
    assert.ok(["up1/gpt-4o", "up1/claude", "up2/gpt-4o"].includes(resolved.resolvedAlias), `got ${resolved.resolvedAlias}`);
  }
});

test("裸模型：可直接调用，model 返回裸模型名", () => {
  const resolved = resolvePublicModelAlias(config, "up1/gpt-4o");
  assert.ok(resolved);
  assert.equal(resolved.resolvedAlias, "up1/gpt-4o");
  assert.equal(resolveExposedModelName(config, "up1/gpt-4o", "up1/gpt-4o", "up1/gpt-4o"), "up1/gpt-4o");
});

test("不存在的模型返回 undefined", () => {
  assert.equal(resolvePublicModelAlias(config, "no-such-model"), undefined);
});

test("校验拒绝：模型组引用模型组、聚合组引用聚合组", () => {
  const badModelGroup: GatewayConfig = {
    ...config,
    model_groups: [
      ...(config.model_groups || []),
      {
        alias: "bad",
        modality: "llm",
        status: "active",
        members: [{ alias: "tier:advanced" }]
      }
    ]
  };
  assert.throws(() => validateGatewayConfig(badModelGroup));

  const badAggregation: GatewayConfig = {
    ...config,
    model_groups: [
      ...(config.model_groups || []),
      {
        alias: "nested",
        modality: "llm",
        status: "active",
        kind: "aggregation",
        members: [{ alias: "pool" }]
      }
    ]
  };
  assert.throws(() => validateGatewayConfig(badAggregation));
});

/**
 * 直连上游模型：调用名为 上游标识符/上游模型名（upstream_id/provider_model），
 * 模型存储别名默认就是上游模型名本身，不占用「上游标识符/模型名」格式，避免与模型组别名冲突。
 */
const directConfig: GatewayConfig = {
  upstreams: [
    {
      id: "up1",
      plugin_id: "openai-compatible",
      status: "active",
      models: [
        { alias: "gpt-4o", provider_model: "gpt-4o", modality: "llm", status: "active" },
        { alias: "claude", provider_model: "claude-3-5", modality: "llm", status: "active" }
      ]
    },
    {
      id: "up2",
      plugin_id: "openai-compatible",
      status: "active",
      models: [{ alias: "gpt-4o", provider_model: "gpt-4o", modality: "llm", status: "active" }]
    }
  ],
  model_groups: [
    {
      alias: "tier:advanced",
      modality: "llm",
      status: "active",
      members: [{ alias: "gpt-4o" }]
    }
  ]
};

test("直连配置：裸模型别名为上游模型名本身，模型组别名不与其冲突", () => {
  assert.doesNotThrow(() => validateGatewayConfig(directConfig));
});

test("直连上游模型：按 上游标识符/上游模型名 解析并锁定该上游", () => {
  const resolved = resolvePublicModelAlias(directConfig, "up1/gpt-4o");
  assert.ok(resolved);
  assert.equal(resolved.resolvedAlias, "gpt-4o");
  assert.deepEqual(resolved.directRoute, { upstream_id: "up1", provider_model: "gpt-4o" });
  assert.equal(resolved.group, undefined);
  assert.equal(
    resolveExposedModelName(directConfig, "up1/gpt-4o", "gpt-4o", "up1/gpt-4o"),
    "up1/gpt-4o"
  );
});

test("直连上游模型：按 上游标识符/上游模型名 匹配，别名自定义时也可直连", () => {
  const resolved = resolvePublicModelAlias(directConfig, "up1/claude-3-5");
  assert.ok(resolved);
  assert.equal(resolved.resolvedAlias, "claude");
  assert.deepEqual(resolved.directRoute, { upstream_id: "up1", provider_model: "claude-3-5" });

  // 也接受 上游标识符/模型别名
  const byAlias = resolvePublicModelAlias(directConfig, "up1/claude");
  assert.ok(byAlias);
  assert.equal(byAlias.resolvedAlias, "claude");
  assert.deepEqual(byAlias.directRoute, { upstream_id: "up1", provider_model: "claude-3-5" });
});

test("直连上游模型：同别名合并多上游时，路由锁定到请求指定的上游", () => {
  const resolved = resolvePublicModelAlias(directConfig, "up1/gpt-4o");
  assert.ok(resolved);
  const model = listModels(directConfig).find((item) => item.alias === "gpt-4o");
  assert.ok(model);
  assert.equal(model.routes.length, 2);
  for (let i = 0; i < 50; i++) {
    const route = selectRouteForResolved(model, resolved);
    assert.equal(route?.upstream_id, "up1", `第 ${i} 次选中了 ${route?.upstream_id}`);
  }
});

test("直连上游模型：未知上游或未知模型名不命中", () => {
  assert.equal(resolvePublicModelAlias(directConfig, "up9/gpt-4o"), undefined);
  assert.equal(resolvePublicModelAlias(directConfig, "up1/no-such-model"), undefined);
});

test("模型组优先：组别名仍解析为模型组，不受直连规则影响", () => {
  const resolved = resolvePublicModelAlias(directConfig, "tier:advanced");
  assert.ok(resolved);
  assert.equal(resolved.resolvedAlias, "gpt-4o");
  assert.ok(resolved.group);
  assert.equal(resolved.directRoute, undefined);
  assert.equal(
    resolveExposedModelName(directConfig, "tier:advanced", "gpt-4o", "up2/gpt-4o"),
    "tier:advanced"
  );
});

test("直连上游模型：上游或模型停用后不可直连", () => {
  const disabled: GatewayConfig = {
    ...directConfig,
    upstreams: [
      { ...directConfig.upstreams[0], status: "disabled" },
      {
        ...directConfig.upstreams[1],
        models: [{ ...directConfig.upstreams[1].models[0], status: "disabled" }]
      }
    ],
    model_groups: []
  };
  assert.equal(resolvePublicModelAlias(disabled, "up1/gpt-4o"), undefined);
  assert.equal(resolvePublicModelAlias(disabled, "up2/gpt-4o"), undefined);
});
