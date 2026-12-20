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
import { handleListModels } from "./models.ts";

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
        { alias: "up1/gpt-a", provider_model: "gpt-a", modality: "text", supports_stream: true, status: "active" },
        {
          alias: "up1/gpt-b",
          provider_model: "gpt-b",
          modality: "text",
          input_types: ["text", "image"],
          output_types: ["text"],
          supports_stream: true,
          status: "active"
        },
        { alias: "up1/hidden", provider_model: "hidden", modality: "text", status: "hidden" }
      ]
    }
  ],
  model_groups: [
    {
      alias: "tier:std",
      name: "标准模型组",
      modality: "text",
      status: "active",
      price: "0.5",
      price_unit: "per_1m_tokens",
      members: [{ alias: "up1/gpt-a" }, { alias: "up1/gpt-b" }]
    },
    {
      alias: "agg:text",
      name: "文本聚合组",
      modality: "text",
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
    model_list_kinds: ["aggregation", "model", "aggregation"]
  });
  assert.equal(saved.status, 200);
  // 去重并按固定顺序返回
  assert.deepEqual(saved.data.settings.model_list_kinds, ["model", "aggregation"]);
  assert.deepEqual(getSettings()?.model_list_kinds, ["model", "aggregation"]);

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
  assert.equal(models[0].kind, "model_group");
  assert.equal(models[0].is_group, true);
});

test("/v1/models：可多选展示裸模型、模型组与聚合组", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  await callAdmin(env, "PUT", "/admin/api/settings", {
    model_list_kinds: ["model", "model_group", "aggregation"]
  });

  const models = await listModelIds(env);
  assert.deepEqual(models.map((item) => item.id), ["up1/gpt-a", "up1/gpt-b", "tier:std", "agg:text"]);

  const bare = models.find((item) => item.id === "up1/gpt-a");
  assert.equal(bare.kind, "model");
  assert.equal(bare.is_group, false);
  assert.equal(bare.modality, "text");
  assert.equal(bare.reasoning_type, "standard");

  const modelGroup = models.find((item) => item.id === "tier:std");
  assert.equal(modelGroup.kind, "model_group");
  assert.equal(modelGroup.is_group, true);
  assert.equal(modelGroup.members_count, 2);

  const aggregation = models.find((item) => item.id === "agg:text");
  assert.equal(aggregation.kind, "aggregation");
  assert.equal(aggregation.is_group, true);
  assert.equal(aggregation.members_count, 2);

  // 隐藏模型不展示
  assert.equal(models.some((item) => item.id === "up1/hidden"), false);
});

test("/v1/models：聚合组可单独展示", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  await callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: ["aggregation"] });
  const models = await listModelIds(env);
  assert.deepEqual(models.map((item) => item.id), ["agg:text"]);
  assert.equal(models[0].kind, "aggregation");
});

test("/v1/models：裸模型同样受 API Key 白名单、用户启用与模态筛选", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  await callAdmin(env, "PUT", "/admin/api/settings", {
    model_list_kinds: ["model", "model_group", "aggregation"]
  });

  const allowed = await listModelIds(env, { allowed_models: ["up1/gpt-a", "agg:text"] });
  assert.deepEqual(allowed.map((item) => item.id), ["up1/gpt-a", "agg:text"]);

  const enabled = await listModelIds(env, { enabled_models: ["up1/gpt-b"] });
  assert.deepEqual(enabled.map((item) => item.id), ["up1/gpt-b"]);

  const disabledAll = await listModelIds(env, { enabled_models: [] });
  assert.deepEqual(disabledAll, []);

  const imageOnly = await listModelIds(env, {}, "?modality=image");
  assert.deepEqual(imageOnly, []);
});

test("/v1/models：返回输入/输出类型，未配置时按模态推断，模型组取成员并集", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  await callAdmin(env, "PUT", "/admin/api/settings", {
    model_list_kinds: ["model", "model_group", "aggregation"]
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

  // 模型组与聚合组的输入类型取可达成员的并集
  const modelGroup = models.find((item) => item.id === "tier:std");
  assert.deepEqual(modelGroup.input_types, ["text", "image"]);
  assert.deepEqual(modelGroup.output_types, ["text"]);
  assert.equal(modelGroup.architecture.modality, "text+image->text");
  assert.equal(modelGroup.price, "0.5");
  assert.equal(modelGroup.price_unit, "per_1m_tokens");
  const aggregation = models.find((item) => item.id === "agg:text");
  assert.deepEqual(aggregation.input_types, ["text", "image"]);
  assert.deepEqual(aggregation.output_types, ["text"]);
  assert.equal(aggregation.architecture.modality, "text+image->text");
});

test("管理后台：模型输入/输出类型多选可保存、去重排序并拒绝非法值", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  const saved = await callAdmin(env, "POST", "/admin/api/models", {
    model: {
      upstream_id: "up1",
      alias: "up1/vision-plus",
      provider_model: "vision-plus",
      modality: "text",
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
        modality: "text",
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
        modality: "text",
        output_types: []
      }
    }),
    /output_types/
  );
});

test("管理后台：模型组可配置价格与计费单位并在模型目录返回", async () => {
  const { db } = createFakeDb(CONFIG);
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  const saved = await callAdmin(env, "PUT", "/admin/api/model-groups/" + encodeURIComponent("tier:std"), {
    group: {
      alias: "tier:std",
      name: "标准模型组",
      modality: "text",
      kind: "model_group",
      status: "active",
      price: "0.25",
      price_unit: "per_1m_tokens",
      members: [{ alias: "up1/gpt-a" }, { alias: "up1/gpt-b" }]
    }
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.group.price, "0.25");
  assert.equal(saved.data.group.price_unit, "per_1m_tokens");

  await callAdmin(env, "PUT", "/admin/api/settings", { model_list_kinds: ["model_group"] });
  const models = await listModelIds(env);
  const group = models.find((item) => item.id === "tier:std");
  assert.equal(group.price, "0.25");
  assert.equal(group.price_unit, "per_1m_tokens");
});
