/**
 * 模型列表展示类型设置回归测试。
 *
 * 运行方式：
 *   npx esbuild src/routes/models.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/models.test.mjs
 *   node --test <tmp>/models.test.mjs
 *
 * 覆盖：站点设置 model_list_kinds 的读取/保存/校验，以及 /v1/models 按设置展示
 * 裸模型、模型组、聚合组（含默认值、多选、白名单与用户启用过滤）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuthContext, Env } from "../types.ts";
import { handleAdminRequest } from "./admin.ts";
import { handleListAggregationGroups, handleListModels } from "./models.ts";
import { routeRequest } from "../index.ts";

const ADMIN_TOKEN = "test-admin-token";

function createFakeDb(config: unknown) {
  let configJson = JSON.stringify(config);
  let settingsJson: string | undefined;

  const db = {
    prepare(sql: string) {
      const statement = {
        args: [] as unknown[],
        bind(...args: unknown[]) {
          statement.args = args;
          return statement;
        },
        async first<T>() {
          if (sql.includes("SELECT config_json FROM gateway_configs")) {
            return { config_json: configJson } as T;
          }
          if (sql.includes("SELECT settings_json FROM site_settings")) {
            return (settingsJson ? { settings_json: settingsJson } : null) as T;
          }
          throw new Error("unexpected first SQL: " + sql);
        },
        async run() {
          if (sql.includes("INSERT INTO gateway_configs")) {
            configJson = String(statement.args[1]);
            return {};
          }
          if (sql.includes("INSERT INTO site_settings")) {
            settingsJson = String(statement.args[1]);
            return {};
          }
          throw new Error("unexpected run SQL: " + sql);
        }
      };
      return statement;
    }
  };

  return { db, getSettings: () => (settingsJson ? JSON.parse(settingsJson) : undefined) };
}

const CONFIG = {
  upstreams: [
    {
      id: "up1",
      name: "U1",
      plugin_id: "openai-compatible",
      base_url: "https://example.com/v1",
      credential_id: "env:TEST_KEY",
      status: "active",
      models: [
        { alias: "up1/gpt-a", provider_model: "gpt-a", modality: "llm", supports_stream: true, status: "active" },
        {
          alias: "up1/gpt-b",
          provider_model: "gpt-b",
          modality: "llm",
          input_types: ["text", "image"],
          output_types: ["text"],
          input_price: "2",
          output_price: "8",
          cache_price: "0.5",
          price_unit: "per_1m_tokens",
          supports_stream: true,
          status: "active"
        },
        { alias: "up1/hidden", provider_model: "hidden", modality: "llm", status: "hidden" }
      ]
    }
  ],
  model_groups: [
    {
      alias: "tier:std",
      name: "标准模型组",
      modality: "llm",
      status: "active",
      input_price: "0.5",
      output_price: "1.5",
      cache_price: "0.1",
      price_unit: "per_1m_tokens",
      members: [{ alias: "up1/gpt-a" }, { alias: "up1/gpt-b" }]
    },
    {
      alias: "agg:text",
      name: "文本聚合组",
      modality: "llm",
      status: "active",
      kind: "aggregation",
      members: [{ alias: "tier:std" }, { alias: "up1/gpt-b" }]
    }
  ]
};

async function callAdmin(env: Env, method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const request = new Request("http://localhost:3000" + path, {
    method,
    headers: {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const response = await handleAdminRequest(request, env, "test-request", path);
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

async function listModelIds(env: Env, auth?: Partial<AuthContext>, query = ""): Promise<any[]> {
  const request = new Request("http://localhost:3000/v1/models" + query);
  const response = await handleListModels(
    request,
    env,
    { organization_id: "org1", api_key_id: "key1", ...auth },
    "test-request"
  );
  const data = (await response.json()) as { data: any[] };
  return data.data;
}

test("站点设置：模型列表展示默认仅模型组，可多选保存并校验入参", async () => {
  const { db, getSettings } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  const initial = await callAdmin(env, "GET", "/admin/api/settings");
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data.settings.model_list_kinds, ["model_group"]);

  const saved = await callAdmin(env, "PUT", "/admin/api/settings", {
    model_list_kinds: ["model_group", "model", "model_group"]
  });
  assert.equal(saved.status, 200);
  // 去重并按固定顺序返回
  assert.deepEqual(saved.data.settings.model_list_kinds, ["model", "model_group"]);
  assert.deepEqual(getSettings()?.model_list_kinds, ["model", "model_group"]);

  // 聚合组已从模型列表展示设置中移除，不再接受
  await assert.rejects(
    () => callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: ["aggregation"] }),
    /model_list_kinds/
  );

  await assert.rejects(
    () => callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: ["bogus"] }),
    /model_list_kinds/
  );
  await assert.rejects(
    () => callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: [] }),
    /至少需要选择一种模型类型/
  );
  await assert.rejects(
    () => callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: "model" }),
    /model_list_kinds/
  );

  const reset = await callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: null });
  assert.equal(reset.status, 200);
  assert.deepEqual(reset.data.settings.model_list_kinds, ["model_group"]);
});

test("/v1/models：未设置时默认只返回模型组", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  const models = await listModelIds(env);
  assert.deepEqual(models.map((item) => item.id), ["tier:std"]);
  assert.equal(models[0].kind, "chat");
  assert.equal(models[0].entry_kind, "model_group");
  assert.equal(models[0].is_group, true);
  assert.deepEqual(models[0].modalities, { input: ["text", "image"], output: ["text"] });
  assert.deepEqual(models[0].input_modalities, ["text", "image"]);
  assert.deepEqual(models[0].output_modalities, ["text"]);
});

test("/v1/models：可多选展示裸模型与模型组（不含聚合组）", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  await callAdmin(env, "PUT", "/admin/api/settings", {
    model_list_kinds: ["model", "model_group"]
  });

  const models = await listModelIds(env);
  assert.deepEqual(models.map((item) => item.id), ["up1/gpt-a", "up1/gpt-b", "tier:std"]);

  const bare = models.find((item) => item.id === "up1/gpt-a");
  assert.equal(bare.kind, "chat");
  assert.equal(bare.entry_kind, "model");
  assert.equal(bare.is_group, false);
  assert.equal(bare.modality, "llm");
  assert.equal(bare.reasoning_type, "standard");

  const modelGroup = models.find((item) => item.id === "tier:std");
  assert.equal(modelGroup.kind, "chat");
  assert.equal(modelGroup.entry_kind, "model_group");
  assert.equal(modelGroup.is_group, true);
  assert.equal(modelGroup.members_count, 2);

  // 聚合组不再出现在普通模型列表中
  assert.equal(models.some((item) => item.id === "agg:text"), false);

  // 隐藏模型不展示
  assert.equal(models.some((item) => item.id === "up1/hidden"), false);
});

test("/v1/models：按能力类型输出 kind 与标准 modalities 字段，下游可识别视频/图片/决策模型", async () => {
  const config = {
    upstreams: [
      {
        ...CONFIG.upstreams[0],
        models: [
          ...CONFIG.upstreams[0].models,
          {
            alias: "up1/wan-video",
            provider_model: "wan-video",
            modality: "video_generation",
            input_types: ["text", "image"],
            output_types: ["video"],
            status: "active"
          },
          {
            alias: "up1/flux-image",
            provider_model: "flux-image",
            modality: "image_generation",
            input_types: ["text"],
            output_types: ["image"],
            status: "active"
          },
          {
            alias: "up1/route-decision",
            provider_model: "route-decision",
            modality: "decision",
            status: "active"
          }
        ]
      }
    ],
    model_groups: [
      ...CONFIG.model_groups,
      {
        alias: "video:wan",
        name: "视频组",
        modality: "video_generation",
        status: "active",
        members: [{ alias: "up1/wan-video" }]
      }
    ]
  };
  const { db } = createFakeDb(config);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;
  await callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: ["model", "model_group"] });

  const models = await listModelIds(env);
  const videoGroup = models.find((item) => item.id === "video:wan");
  assert.equal(videoGroup.kind, "video");
  assert.equal(videoGroup.entry_kind, "model_group");
  assert.equal(videoGroup.is_group, true);
  assert.deepEqual(videoGroup.input_modalities, ["text", "image"]);
  assert.deepEqual(videoGroup.output_modalities, ["video"]);
  assert.deepEqual(videoGroup.modalities, { input: ["text", "image"], output: ["video"] });
  assert.equal(videoGroup.architecture.modality, "text+image->video");

  const video = models.find((item) => item.id === "up1/wan-video");
  assert.equal(video.kind, "video");
  assert.equal(video.entry_kind, "model");
  assert.deepEqual(video.modalities, { input: ["text", "image"], output: ["video"] });

  const image = models.find((item) => item.id === "up1/flux-image");
  assert.equal(image.kind, "image");
  assert.deepEqual(image.output_modalities, ["image"]);

  const decision = models.find((item) => item.id === "up1/route-decision");
  assert.equal(decision.kind, "decision");
  assert.deepEqual(decision.modalities, { input: ["text"], output: ["text"] });
});

test("/v1/models：展示设置不再接受聚合组，普通列表始终不返回聚合组", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  await assert.rejects(
    () => callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: ["aggregation"] }),
    /model_list_kinds/
  );

  await callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: ["model", "model_group"] });
  const models = await listModelIds(env);
  assert.deepEqual(models.map((item) => item.id), ["up1/gpt-a", "up1/gpt-b", "tier:std"]);
  assert.equal(models.some((item) => item.entry_kind === "aggregation"), false);
  assert.equal(models.some((item) => item.id === "agg:text"), false);
});

test("/v1/models：裸模型同样受 API Key 白名单、用户启用与模态筛选", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  await callAdmin(env, "PUT", "/admin/api/settings", {
    model_list_kinds: ["model", "model_group"]
  });

  const allowed = await listModelIds(env, { allowed_models: ["up1/gpt-a", "tier:std"] });
  assert.deepEqual(allowed.map((item) => item.id), ["up1/gpt-a", "tier:std"]);

  const enabled = await listModelIds(env, { enabled_models: ["up1/gpt-b"] });
  assert.deepEqual(enabled.map((item) => item.id), ["up1/gpt-b"]);

  const disabledAll = await listModelIds(env, { enabled_models: [] });
  assert.deepEqual(disabledAll, []);

  const imageOnly = await listModelIds(env, {}, "?modality=image");
  assert.deepEqual(imageOnly, []);
});

test("/v1/models：支持新能力模态筛选，并兼容旧版 text 查询值", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  await callAdmin(env, "PUT", "/admin/api/settings", {
    model_list_kinds: ["model", "model_group"]
  });

  const llmOnly = await listModelIds(env, {}, "?modality=llm");
  assert.deepEqual(llmOnly.map((item) => item.id), ["up1/gpt-a", "up1/gpt-b", "tier:std"]);

  const legacyText = await listModelIds(env, {}, "?modality=text");
  assert.deepEqual(legacyText.map((item) => item.id), ["up1/gpt-a", "up1/gpt-b", "tier:std"]);

  const embeddingOnly = await listModelIds(env, {}, "?modality=embedding");
  assert.deepEqual(embeddingOnly, []);
});

test("/v1/models：返回输入/输出类型，未配置时按模态推断，模型组取成员并集", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  await callAdmin(env, "PUT", "/admin/api/settings", {
    model_list_kinds: ["model", "model_group"]
  });
  const models = await listModelIds(env);

  // 文本模型未配置时默认输入输出均为文本
  const legacy = models.find((item) => item.id === "up1/gpt-a");
  assert.deepEqual(legacy.input_types, ["text"]);
  assert.deepEqual(legacy.output_types, ["text"]);
  assert.deepEqual(legacy.architecture, {
    modality: "text->text",
    input_modalities: ["text"],
    output_modalities: ["text"]
  });

  // 显式配置的多选输入类型原样返回
  const vision = models.find((item) => item.id === "up1/gpt-b");
  assert.deepEqual(vision.input_types, ["text", "image"]);
  assert.deepEqual(vision.output_types, ["text"]);
  assert.deepEqual(vision.architecture, {
    modality: "text+image->text",
    input_modalities: ["text", "image"],
    output_modalities: ["text"]
  });
  // 三档价格原样返回
  assert.equal(vision.input_price, "2");
  assert.equal(vision.output_price, "8");
  assert.equal(vision.cache_price, "0.5");
  assert.equal(vision.price_unit, "per_1m_tokens");
  // 未配置价格的模型三档均为 null
  assert.equal(legacy.input_price, null);
  assert.equal(legacy.output_price, null);
  assert.equal(legacy.cache_price, null);
  assert.equal(legacy.price_unit, null);

  // 模型组的输入类型取可达成员的并集
  const modelGroup = models.find((item) => item.id === "tier:std");
  assert.deepEqual(modelGroup.input_types, ["text", "image"]);
  assert.deepEqual(modelGroup.output_types, ["text"]);
  assert.equal(modelGroup.architecture.modality, "text+image->text");
  assert.equal(modelGroup.input_price, "0.5");
  assert.equal(modelGroup.output_price, "1.5");
  assert.equal(modelGroup.cache_price, "0.1");
  assert.equal(modelGroup.price_unit, "per_1m_tokens");
  // 聚合组不在模型列表中
  assert.equal(models.some((item) => item.id === "agg:text"), false);
});

test("管理后台：模型输入/输出类型多选可保存、去重排序并拒绝非法值", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  const saved = await callAdmin(env, "POST", "/admin/api/models", {
    model: {
      upstream_id: "up1",
      alias: "up1/vision-plus",
      provider_model: "vision-plus",
      modality: "llm",
      input_types: ["image", "text", "image"],
      output_types: ["text", "image"]
    }
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data.model.input_types, ["text", "image"]);
  assert.deepEqual(saved.data.model.output_types, ["text", "image"]);
  assert.deepEqual(saved.data.model.architecture, {
    modality: "text+image->text+image",
    input_modalities: ["text", "image"],
    output_modalities: ["text", "image"]
  });

  await assert.rejects(
    () => callAdmin(env, "POST", "/admin/api/models", {
      model: {
        upstream_id: "up1",
        alias: "up1/bad-media",
        provider_model: "bad-media",
        modality: "llm",
        input_types: ["text", "hologram"]
      }
    }),
    /input_types/
  );
  await assert.rejects(
    () => callAdmin(env, "POST", "/admin/api/models", {
      model: {
        upstream_id: "up1",
        alias: "up1/empty-media",
        provider_model: "empty-media",
        modality: "llm",
        output_types: []
      }
    }),
    /output_types/
  );
});

test("管理后台：模型与模型组均可配置输入/输出/缓存三档价格并在模型目录返回", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  const saved = await callAdmin(env, "PUT", "/admin/api/model-groups/" + encodeURIComponent("tier:std"), {
    group: {
      alias: "tier:std",
      name: "标准模型组",
      modality: "llm",
      kind: "model_group",
      status: "active",
      input_price: "0.25",
      output_price: "1.25",
      cache_price: "0.05",
      price_unit: "per_1m_tokens",
      members: [{ alias: "up1/gpt-a" }, { alias: "up1/gpt-b" }]
    }
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.group.input_price, "0.25");
  assert.equal(saved.data.group.output_price, "1.25");
  assert.equal(saved.data.group.cache_price, "0.05");
  assert.equal(saved.data.group.price_unit, "per_1m_tokens");

  const savedModel = await callAdmin(env, "PUT", "/admin/api/models/" + encodeURIComponent("up1/gpt-a"), {
    model: {
      upstream_id: "up1",
      alias: "up1/gpt-a",
      provider_model: "gpt-a",
      modality: "llm",
      input_price: "3",
      output_price: "12",
      cache_price: "0.3",
      price_unit: "per_1m_tokens"
    }
  });
  assert.equal(savedModel.status, 200);
  assert.equal(savedModel.data.model.input_price, "3");
  assert.equal(savedModel.data.model.output_price, "12");
  assert.equal(savedModel.data.model.cache_price, "0.3");

  await callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: ["model", "model_group"] });
  const models = await listModelIds(env);
  const group = models.find((item) => item.id === "tier:std");
  assert.equal(group.input_price, "0.25");
  assert.equal(group.output_price, "1.25");
  assert.equal(group.cache_price, "0.05");
  assert.equal(group.price_unit, "per_1m_tokens");
  const bare = models.find((item) => item.id === "up1/gpt-a");
  assert.equal(bare.input_price, "3");
  assert.equal(bare.output_price, "12");
  assert.equal(bare.cache_price, "0.3");
});

test("/v1/models：aggregation 参数仅展示指定聚合组的成员模型，且不受展示种类设置影响", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  // 默认站点设置仅展示模型组；显式指定聚合组仍返回其直接成员（裸模型 + 模型组）
  const members = await listModelIds(env, {}, "?aggregation=agg%3Atext");
  assert.deepEqual(members.map((item) => item.id), ["up1/gpt-b", "tier:std"]);
  assert.equal(members.find((item) => item.id === "up1/gpt-b")?.entry_kind, "model");
  assert.equal(members.find((item) => item.id === "tier:std")?.entry_kind, "model_group");
  assert.equal(members.some((item) => item.id === "agg:text"), false);
  assert.equal(members.some((item) => item.id === "up1/gpt-a"), false);

  // 站点设置只勾选模型组时，显式聚合组过滤依然返回其成员
  await callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: ["model_group"] });
  const again = await listModelIds(env, {}, "?aggregation=agg%3Atext");
  assert.deepEqual(again.map((item) => item.id), ["up1/gpt-b", "tier:std"]);
});

test("/v1/models：aggregation 过滤与 modality、访问控制组合生效，未知/非聚合组别名返回空", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  const imageOnly = await listModelIds(env, {}, "?aggregation=agg%3Atext&modality=image");
  assert.deepEqual(imageOnly, []);

  const textOnly = await listModelIds(env, {}, "?aggregation=agg%3Atext&modality=text");
  assert.deepEqual(textOnly.map((item) => item.id), ["up1/gpt-b", "tier:std"]);

  const allowed = await listModelIds(env, { allowed_models: ["up1/gpt-b"] }, "?aggregation=agg%3Atext");
  assert.deepEqual(allowed.map((item) => item.id), ["up1/gpt-b"]);

  const enabled = await listModelIds(env, { enabled_models: ["tier:std"] }, "?aggregation=agg%3Atext");
  assert.deepEqual(enabled.map((item) => item.id), ["tier:std"]);

  const disabledAll = await listModelIds(env, { enabled_models: [] }, "?aggregation=agg%3Atext");
  assert.deepEqual(disabledAll, []);

  const unknown = await listModelIds(env, {}, "?aggregation=agg%3Amissing");
  assert.deepEqual(unknown, []);

  const notAggregation = await listModelIds(env, {}, "?aggregation=tier%3Astd");
  assert.deepEqual(notAggregation, []);

  // 空参数等同于不传，走普通模型列表
  const emptyParam = await listModelIds(env, {}, "?aggregation=");
  assert.deepEqual(emptyParam.map((item) => item.id), ["tier:std"]);
});

async function listAggregationGroups(env: Env, auth?: Partial<AuthContext>, query = ""): Promise<any[]> {
  const request = new Request("http://localhost:3000/v1/aggregation-groups" + query);
  const response = await handleListAggregationGroups(
    request,
    env,
    { organization_id: "org1", api_key_id: "key1", ...auth },
    "test-request"
  );
  const data = (await response.json()) as { data: any[] };
  return data.data;
}

test("聚合组列表：仅返回聚合组，不受站点展示种类设置影响", async () => {
  const config = {
    ...CONFIG,
    model_groups: [
      ...CONFIG.model_groups,
      {
        alias: "agg:std",
        name: "标准聚合组",
        modality: "llm",
        status: "active",
        kind: "aggregation",
        members: [{ alias: "tier:std" }]
      },
      {
        alias: "agg:off",
        modality: "llm",
        status: "disabled",
        kind: "aggregation",
        members: [{ alias: "tier:std" }]
      }
    ]
  };
  const { db } = createFakeDb(config);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  const groups = await listAggregationGroups(env);
  assert.deepEqual(groups.map((item) => item.id), ["agg:text", "agg:std"]);
  assert.equal(groups.every((item) => item.entry_kind === "aggregation" && item.is_group === true), true);
  assert.equal(groups.find((item) => item.id === "agg:text")?.members_count, 2);
  assert.equal(groups.find((item) => item.id === "agg:std")?.members_count, 1);
  assert.equal(groups.some((item) => item.id === "tier:std" || item.id === "agg:off"), false);

  // 站点设置仅展示模型组时，聚合组列表依然返回聚合组
  await callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: ["model_group"] });
  const again = await listAggregationGroups(env);
  assert.deepEqual(again.map((item) => item.id), ["agg:text", "agg:std"]);
});

test("聚合组列表：受访问控制与 modality 过滤，非法 modality 返回空", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  const allowed = await listAggregationGroups(env, { allowed_models: ["agg:text"] });
  assert.deepEqual(allowed.map((item) => item.id), ["agg:text"]);
  const notAllowed = await listAggregationGroups(env, { allowed_models: ["tier:std"] });
  assert.deepEqual(notAllowed, []);

  const enabled = await listAggregationGroups(env, { enabled_models: ["agg:text"] });
  assert.deepEqual(enabled.map((item) => item.id), ["agg:text"]);
  const disabledAll = await listAggregationGroups(env, { enabled_models: [] });
  assert.deepEqual(disabledAll, []);

  const textOnly = await listAggregationGroups(env, {}, "?modality=text");
  assert.deepEqual(textOnly.map((item) => item.id), ["agg:text"]);
  const imageOnly = await listAggregationGroups(env, {}, "?modality=image");
  assert.deepEqual(imageOnly, []);
  const invalidModality = await listAggregationGroups(env, {}, "?modality=bogus");
  assert.deepEqual(invalidModality, []);
});

test("路由：GET /v1/aggregation-groups 已接入鉴权入口", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db, DEV_API_KEY: "test-dev-key" } as unknown as Env;
  const response = await routeRequest(
    new Request("http://localhost:3000/v1/aggregation-groups", {
      headers: { Authorization: "Bearer test-dev-key" }
    }),
    env,
    "test-request"
  );
  assert.equal(response.status, 200);
  const data = (await response.json()) as { data: any[] };
  assert.deepEqual(data.data.map((item) => item.id), ["agg:text"]);
});

test("价格：旧版单一 price 兼容为输入/输出同价，非法价格被拒绝", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  // 旧版 price 只补空位：未显式设置输入/输出时两者都取旧值
  const legacySaved = await callAdmin(env, "PUT", "/admin/api/models/" + encodeURIComponent("up1/gpt-a"), {
    model: {
      upstream_id: "up1",
      alias: "up1/gpt-a",
      provider_model: "gpt-a",
      modality: "llm",
      price: "0.7",
      price_unit: "per_1m_tokens"
    }
  });
  assert.equal(legacySaved.status, 200);
  assert.equal(legacySaved.data.model.input_price, "0.7");
  assert.equal(legacySaved.data.model.output_price, "0.7");
  assert.equal(legacySaved.data.model.cache_price, null);

  // 显式设置优先于旧值
  const explicit = await callAdmin(env, "PUT", "/admin/api/models/" + encodeURIComponent("up1/gpt-a"), {
    model: {
      upstream_id: "up1",
      alias: "up1/gpt-a",
      provider_model: "gpt-a",
      modality: "llm",
      price: "0.7",
      input_price: "1.1",
      price_unit: "per_1m_tokens"
    }
  });
  assert.equal(explicit.data.model.input_price, "1.1");
  assert.equal(explicit.data.model.output_price, "0.7");

  for (const bad of ["abc", "-1", "1.2.3"]) {
    await assert.rejects(
      () =>
        callAdmin(env, "POST", "/admin/api/models", {
          model: {
            upstream_id: "up1",
            alias: "up1/bad-price-" + bad,
            provider_model: "bad-price",
            modality: "llm",
            input_price: bad
          }
        }),
      /input_price/
    );
  }
});

test("价格：支持按秒计费 per_second（视频、音频），模型与模型组均可保存并在模型目录返回", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  const savedModel = await callAdmin(env, "POST", "/admin/api/models", {
    model: {
      upstream_id: "up1",
      alias: "up1/video-a",
      provider_model: "video-a",
      modality: "video_generation",
      output_price: "0.5",
      price_unit: "per_second"
    }
  });
  assert.equal(savedModel.status, 200);
  assert.equal(savedModel.data.model.price_unit, "per_second");
  assert.equal(savedModel.data.model.output_price, "0.5");

  const savedGroup = await callAdmin(env, "POST", "/admin/api/model-groups", {
    group: {
      alias: "tier:video",
      name: "视频模型组",
      modality: "video_generation",
      kind: "model_group",
      status: "active",
      input_price: "0.1",
      output_price: "0.8",
      price_unit: "per_second",
      members: [{ alias: "up1/video-a" }]
    }
  });
  assert.equal(savedGroup.status, 200);
  assert.equal(savedGroup.data.group.price_unit, "per_second");

  await callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: ["model", "model_group"] });
  const models = await listModelIds(env, {}, "?modality=video_generation");
  const video = models.find((item) => item.id === "up1/video-a");
  assert.equal(video.output_price, "0.5");
  assert.equal(video.price_unit, "per_second");
  const group = models.find((item) => item.id === "tier:video");
  assert.equal(group.price_unit, "per_second");
  assert.equal(group.output_price, "0.8");

  const configWith = (unit: string) =>
    JSON.stringify({
      upstreams: [
        {
          id: "up1",
          plugin_id: "openai-compatible",
          base_url: "https://example.com/v1",
          models: [
            {
              alias: "up1/video-a",
              provider_model: "video-a",
              modality: "video_generation",
              output_price: "0.5",
              price_unit: unit
            }
          ]
        }
      ]
    });
  const accepted = await callAdmin(env, "POST", "/admin/api/config/validate", { config_json: configWith("per_second") });
  assert.equal(accepted.data.valid, true);
  const rejected = await callAdmin(env, "POST", "/admin/api/config/validate", { config_json: configWith("per_minute") });
  assert.equal(rejected.data.valid, false);
  assert.match(String(rejected.data.error), /price_unit/);
});

test("价格：支持时间段与阶梯计费（模型与模型组），非法配置被拒绝", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  const timeRules = [{ name: "夜间优惠", start: "22:00", end: "06:00", output_price: "0.25" }];
  const tiers = [{ up_to: "600", output_price: "0.5" }, { output_price: "0.4" }];

  const savedModel = await callAdmin(env, "POST", "/admin/api/models", {
    model: {
      upstream_id: "up1",
      alias: "up1/video-b",
      provider_model: "video-b",
      modality: "video_generation",
      output_price: "0.5",
      price_unit: "per_second",
      price_timezone: "Asia/Shanghai",
      price_time_rules: timeRules,
      price_tiers: tiers
    }
  });
  assert.equal(savedModel.status, 200);
  assert.equal(savedModel.data.model.price_timezone, "Asia/Shanghai");
  assert.deepEqual(savedModel.data.model.price_time_rules, timeRules);
  assert.deepEqual(savedModel.data.model.price_tiers, tiers);

  const savedGroup = await callAdmin(env, "POST", "/admin/api/model-groups", {
    group: {
      alias: "tier:video2",
      name: "视频分时组",
      modality: "video_generation",
      kind: "model_group",
      status: "active",
      output_price: "0.5",
      price_unit: "per_second",
      price_timezone: "UTC",
      price_time_rules: timeRules,
      price_tiers: tiers,
      members: [{ alias: "up1/video-b" }]
    }
  });
  assert.equal(savedGroup.status, 200);
  assert.equal(savedGroup.data.group.price_timezone, "UTC");
  assert.deepEqual(savedGroup.data.group.price_time_rules, timeRules);
  assert.deepEqual(savedGroup.data.group.price_tiers, tiers);

  await callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: ["model", "model_group"] });
  const models = await listModelIds(env, {}, "?modality=video_generation");
  const video = models.find((item) => item.id === "up1/video-b");
  assert.equal(video.price_unit, "per_second");
  assert.equal(video.price_timezone, "Asia/Shanghai");
  assert.deepEqual(video.price_time_rules, timeRules);
  assert.deepEqual(video.price_tiers, tiers);
  const group = models.find((item) => item.id === "tier:video2");
  assert.equal(group.price_timezone, "UTC");
  assert.deepEqual(group.price_time_rules, timeRules);
  assert.deepEqual(group.price_tiers, tiers);

  // 表单文本域提交的 JSON 字符串同样可以保存
  const fromString = await callAdmin(env, "POST", "/admin/api/models", {
    model: {
      upstream_id: "up1",
      alias: "up1/audio-b",
      provider_model: "audio-b",
      modality: "tts",
      output_price: "0.2",
      price_unit: "per_second",
      price_time_rules: JSON.stringify([{ start: "09:00", end: "18:00", output_price: "0.3" }]),
      price_tiers: JSON.stringify([{ output_price: "0.6" }])
    }
  });
  assert.equal(fromString.status, 200);
  assert.deepEqual(fromString.data.model.price_time_rules, [{ start: "09:00", end: "18:00", output_price: "0.3" }]);
  assert.deepEqual(fromString.data.model.price_tiers, [{ output_price: "0.6" }]);

  // 非法配置被拒绝
  const invalidCases: Array<[Record<string, unknown>, RegExp]> = [
    [{ price_time_rules: [{ start: "22:00", end: "22:00", output_price: "1" }] }, /start 与 end 不能相同/],
    [{ price_time_rules: [{ start: "22:00", end: "06:00", days: [9], output_price: "1" }] }, /days 只能包含 1~7 的整数/],
    [{ price_time_rules: [{ start: "22:00", end: "06:00" }] }, /至少需要配置/],
    [{ price_tiers: [{ output_price: "1" }, { output_price: "0.5" }] }, /up_to 不能为空/],
    [{ price_tiers: [{ up_to: "100", output_price: "1" }, { up_to: "50", output_price: "0.5" }] }, /必须大于上一档上限/],
    [{ price_tiers: [{ up_to: "abc", output_price: "1" }] }, /up_to 必须是非负数字/],
    [{ price_timezone: "Mars/Olympus" }, /price_timezone 无效/],
    [{ price_time_rules: "[not json" }, /不是合法 JSON/]
  ];
  for (let index = 0; index < invalidCases.length; index++) {
    const [extra, pattern] = invalidCases[index];
    await assert.rejects(
      () =>
        callAdmin(env, "POST", "/admin/api/models", {
          model: {
            upstream_id: "up1",
            alias: "up1/bad-extras-" + index,
            provider_model: "bad-extras",
            modality: "video_generation",
            ...extra
          }
        }),
      pattern
    );
  }
});
