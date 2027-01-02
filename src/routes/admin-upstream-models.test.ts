/**
 * 「拉取上游模型」元数据回归测试。
 *
 * 运行方式：
 *   npx esbuild src/routes/admin-upstream-models.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/upstream-models.test.mjs
 *   node --test <tmp>/upstream-models.test.mjs
 *
 * 覆盖场景：拉取接口带回上游名称、标识、归属、描述、上下文长度与原始价格；
 * 勾选添加时这些元数据一并落库；编辑模型时未提交元数据不会把它抹掉。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Env } from "../types.ts";
import { handleAdminRequest } from "./admin.ts";

const ADMIN_TOKEN = "test-admin-token";

function createFakeDb() {
  let stored: string | undefined;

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
            return (stored ? { config_json: stored } : null) as T;
          }
          throw new Error("unexpected first SQL: " + sql);
        },
        async run() {
          if (sql.includes("INSERT INTO gateway_configs")) {
            stored = String(statement.args[1]);
            return {};
          }
          if (sql.includes("DELETE FROM gateway_configs")) {
            stored = undefined;
            return {};
          }
          throw new Error("unexpected run SQL: " + sql);
        }
      };
      return statement;
    }
  };

  return {
    db,
    getStored: () => stored
  };
}

async function call(
  env: Env,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; data: any }> {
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

async function callOk(env: Env, method: string, path: string, body?: unknown): Promise<any> {
  const result = await call(env, method, path, body);
  assert.ok(result.status >= 200 && result.status < 300, `${method} ${path} -> ${result.status} ${JSON.stringify(result.data)}`);
  return result.data;
}

test("拉取上游模型带回元数据，添加时落库且编辑不丢失", async () => {
  const { db, getStored } = createFakeDb();
  const env = { ADMIN_TOKEN, DB: db, TEST_API_KEY: "test-key" } as unknown as Env;

  await callOk(env, "POST", "/admin/api/upstreams", {
    upstream: {
      id: "up1",
      name: "U1",
      plugin_id: "openai-compatible",
      base_url: "https://example.com/v1",
      credential_id: "env:TEST_API_KEY"
    }
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        data: [
          {
            id: "moonshotai/kimi-k3.2-flash",
            name: "MoonshotAI: Kimi K3.2 Flash",
            owned_by: "moonshotai",
            description: "fast multimodal model",
            context_length: 1048576,
            pricing: { prompt: "0.0000003", completion: "0.0000012", input_cache_read: "0.000000006" }
          }
        ]
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    )) as typeof fetch;

  try {
    const fetched = await callOk(env, "GET", "/admin/api/upstreams/up1/models");
    assert.equal(fetched.supported, true);
    assert.equal(fetched.models.length, 1);
    const model = fetched.models[0];
    assert.equal(model.id, "moonshotai/kimi-k3.2-flash");
    assert.equal(model.name, "MoonshotAI: Kimi K3.2 Flash");
    assert.equal(model.owned_by, "moonshotai");
    assert.equal(model.description, "fast multimodal model");
    assert.equal(model.context_length, 1048576);
    assert.deepEqual(model.pricing, { prompt: "0.0000003", completion: "0.0000012", input_cache_read: "0.000000006" });
    assert.equal(model.already_added, false);

    await callOk(env, "POST", "/admin/api/upstreams/up1/models", {
      models: [
        {
          id: model.id,
          alias: model.alias,
          name: model.name,
          owned_by: model.owned_by,
          description: model.description,
          context_length: model.context_length,
          pricing: model.pricing
        }
      ]
    });

    const expectedMeta = {
      name: "MoonshotAI: Kimi K3.2 Flash",
      owned_by: "moonshotai",
      description: "fast multimodal model",
      context_length: 1048576,
      pricing: { prompt: "0.0000003", completion: "0.0000012", input_cache_read: "0.000000006" }
    };

    const findUpstreamModel = (config: any) =>
      config.upstreams.find((item: any) => item.id === "up1").models.find((item: any) => item.alias === model.alias);

    let stored = JSON.parse(getStored() || "{}");
    assert.deepEqual(findUpstreamModel(stored).upstream_meta, expectedMeta);

    const listed = await callOk(env, "GET", "/admin/api/models");
    const listedModel = listed.data.find((item: any) => item.alias === model.alias);
    assert.deepEqual(listedModel.upstream_meta, expectedMeta);

    // 编辑表单不提交 upstream_meta：保存后应保留拉取时带回的元数据
    await callOk(env, "PUT", "/admin/api/models/" + encodeURIComponent(model.alias), {
      model: {
        upstream_id: "up1",
        alias: model.alias,
        provider_model: model.id,
        modality: "llm",
        supports_stream: true,
        status: "active"
      }
    });
    stored = JSON.parse(getStored() || "{}");
    assert.deepEqual(findUpstreamModel(stored).upstream_meta, expectedMeta);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("裸模型默认别名使用上游模型名本身，不占用 上游标识符/模型名 格式", async () => {
  const { db, getStored } = createFakeDb();
  const env = { ADMIN_TOKEN, DB: db, TEST_API_KEY: "test-key" } as unknown as Env;

  await callOk(env, "POST", "/admin/api/upstreams", {
    upstream: {
      id: "up1",
      name: "U1",
      plugin_id: "openai-compatible",
      base_url: "https://example.com/v1",
      credential_id: "env:TEST_API_KEY"
    }
  });

  // 手动新增模型：alias 留空 → 使用 provider_model
  await callOk(env, "POST", "/admin/api/models", {
    model: {
      upstream_id: "up1",
      alias: "",
      provider_model: "gpt-4o-mini",
      modality: "llm",
      supports_stream: true,
      status: "active"
    }
  });

  // 批量添加：未带 alias → 使用上游模型名本身
  await callOk(env, "POST", "/admin/api/upstreams/up1/models", {
    models: [{ id: "deepseek-chat", modality: "llm" }]
  });

  // 拉取列表：默认别名同样为上游模型名本身
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ data: [{ id: "qwen-plus" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    })) as unknown as typeof fetch;
  try {
    const listed = await callOk(env, "GET", "/admin/api/upstreams/up1/models");
    const fetched = (listed.models || []).find((item: any) => item.id === "qwen-plus");
    assert.ok(fetched);
    assert.equal(fetched.alias, "qwen-plus");
  } finally {
    globalThis.fetch = originalFetch;
  }

  const stored = JSON.parse(getStored() || "{}");
  const aliases = stored.upstreams
    .find((item: any) => item.id === "up1")
    .models.map((item: any) => item.alias)
    .sort();
  assert.deepEqual(aliases, ["deepseek-chat", "gpt-4o-mini"]);
});

test("拉取上游模型带回类型，添加时按上游类型推断模态与输入/输出类型", async () => {
  const { db, getStored } = createFakeDb();
  const env = { ADMIN_TOKEN, DB: db, TEST_API_KEY: "test-key" } as unknown as Env;

  await callOk(env, "POST", "/admin/api/upstreams", {
    upstream: {
      id: "up2",
      name: "U2",
      plugin_id: "openai-compatible",
      base_url: "https://example.com/v1",
      credential_id: "env:TEST_API_KEY"
    }
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        data: [
          {
            id: "black-forest-labs/flux",
            name: "FLUX",
            architecture: { modality: "text->image", input_modalities: ["text"], output_modalities: ["image"] }
          }
        ]
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    )) as typeof fetch;

  try {
    const fetched = await callOk(env, "GET", "/admin/api/upstreams/up2/models");
    const model = fetched.models[0];
    assert.equal(model.modality, "image_generation");
    assert.deepEqual(model.input_types, ["text"]);
    assert.deepEqual(model.output_types, ["image"]);
    assert.equal(model.upstream_type, "text->image");

    // 只传 upstream_type（未显式传 modality）：服务端按上游类型推断
    await callOk(env, "POST", "/admin/api/upstreams/up2/models", {
      models: [{ id: model.id, alias: model.alias, upstream_type: model.upstream_type }]
    });

    const stored = JSON.parse(getStored() || "{}");
    const entry = stored.upstreams.find((item: any) => item.id === "up2").models[0];
    assert.equal(entry.modality, "image_generation");
    assert.deepEqual(entry.input_types, ["text"]);
    assert.deepEqual(entry.output_types, ["image"]);
    assert.equal(entry.upstream_meta.upstream_type, "text->image");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("拉取上游模型时同步价格与上下文长度，并可同步已添加模型", async () => {
  const { db, getStored } = createFakeDb();
  const env = { ADMIN_TOKEN, DB: db, TEST_API_KEY: "test-key" } as unknown as Env;

  await callOk(env, "POST", "/admin/api/upstreams", {
    upstream: {
      id: "up3",
      name: "U3",
      plugin_id: "openai-compatible",
      base_url: "https://example.com/v1",
      credential_id: "env:TEST_API_KEY"
    }
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        data: [
          {
            id: "openai/gpt-4o",
            name: "GPT-4o",
            context_length: 128000,
            architecture: { modality: "text+image->text", input_modalities: ["text", "image"], output_modalities: ["text"] },
            pricing: { prompt: "0.0000025", completion: "0.00001", input_cache_read: "0.00000125" }
          }
        ]
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    )) as typeof fetch;

  try {
    const fetched = await callOk(env, "GET", "/admin/api/upstreams/up3/models");
    const model = fetched.models[0];
    assert.equal(model.context_length, 128000);
    assert.equal(model.input_price, "2.5");
    assert.equal(model.output_price, "10");
    assert.equal(model.cache_price, "1.25");
    assert.equal(model.price_unit, "per_1m_tokens");
    assert.equal(model.modality, "llm");
    assert.deepEqual(model.input_types, ["text", "image"]);

    await callOk(env, "POST", "/admin/api/upstreams/up3/models", {
      models: [
        {
          id: model.id,
          alias: model.alias,
          context_length: model.context_length,
          pricing: model.pricing,
          modality: model.modality,
          input_types: model.input_types,
          output_types: model.output_types,
          upstream_type: model.upstream_type
        }
      ]
    });

    const findModel = (config: any) =>
      config.upstreams.find((item: any) => item.id === "up3").models.find((item: any) => item.alias === model.alias);

    let stored = JSON.parse(getStored() || "{}");
    let entry = findModel(stored);
    assert.equal(entry.context_length, 128000);
    assert.equal(entry.input_price, "2.5");
    assert.equal(entry.output_price, "10");
    assert.equal(entry.cache_price, "1.25");
    assert.equal(entry.price_unit, "per_1m_tokens");
    assert.equal(entry.modality, "llm");
    assert.deepEqual(entry.input_types, ["text", "image"]);

    // 编辑模型（表单不提交 context_length）后仍保留上下文长度
    await callOk(env, "PUT", "/admin/api/models/" + encodeURIComponent(model.alias), {
      model: {
        upstream_id: "up3",
        alias: model.alias,
        provider_model: model.id,
        modality: "llm",
        supports_stream: true,
        status: "active",
        priority: 3
      }
    });

    stored = JSON.parse(getStored() || "{}");
    entry = findModel(stored);
    assert.equal(entry.context_length, 128000);

    // 同步接口：用上游最新条目更新已添加模型（价格/上下文/元数据），其余配置保持不变
    const sync = await callOk(env, "POST", "/admin/api/upstreams/up3/models/sync", {
      models: [
        {
          id: model.id,
          alias: model.alias,
          name: "GPT-4o",
          context_length: 256000,
          pricing: { prompt: "0.000005", completion: "0.00002" },
          upstream_type: "text->text",
          modality: "llm",
          input_types: ["text"],
          output_types: ["text"]
        }
      ]
    });
    assert.equal(sync.synced, 1);

    stored = JSON.parse(getStored() || "{}");
    entry = findModel(stored);
    assert.equal(entry.context_length, 256000);
    assert.equal(entry.input_price, "5");
    assert.equal(entry.output_price, "20");
    assert.equal(entry.priority, 3);
    assert.equal(entry.upstream_meta.name, "GPT-4o");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
