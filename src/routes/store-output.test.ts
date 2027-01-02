/**
 * API Key 级转存设置回归测试：
 * - 请求显式 store_output 优先于 Key 设置；
 * - 未显式指定时按 Key 设置兜底；
 * - Key 未设置（旧数据）默认转存；
 * - /v1/tasks、/v1/async/images/generations、/v1/videos 三个入口都生效。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { routeRequest } from "../index.ts";
import { resolveStoreOutput } from "../tasks/store-output.ts";
import type { Env } from "../types.ts";

const CONFIG = {
  upstreams: [
    {
      id: "up1",
      name: "U1",
      plugin_id: "openai-compatible",
      base_url: "https://up.example/v1",
      credential_id: "env:TEST_API_KEY",
      status: "active",
      models: [
        { alias: "image-model", provider_model: "gpt-image-1", modality: "image_generation", status: "active" },
        { alias: "video-model", provider_model: "sora-2", modality: "video_generation", status: "active" }
      ]
    }
  ]
};

const USER_ROW = {
  id: "user_1",
  organization_id: "org_1",
  email: "u@example.com",
  name: "",
  nickname: "",
  role: "member",
  status: "active",
  enabled_models: null,
  created_at: "2027-01-01T00:00:00.000Z",
  updated_at: "2027-01-01T00:00:00.000Z"
};

function createFakeDb(apiKeyRow: Record<string, unknown>) {
  const configJson = JSON.stringify(CONFIG);
  return {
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
            return null;
          }
          if (sql.includes("FROM api_keys WHERE key_hash")) {
            return { ...apiKeyRow } as T;
          }
          if (sql.includes("FROM users WHERE id")) {
            return { ...USER_ROW } as T;
          }
          if (sql.includes("credential_usage_counters")) {
            return null;
          }
          if (sql.includes("async_tasks")) {
            throw new Error("no such table: async_tasks");
          }
          throw new Error("unexpected first SQL: " + sql);
        },
        async run() {
          if (sql.includes("INSERT INTO api_keys")) {
            return { results: [], meta: { changes: 1 } };
          }
          if (sql.includes("async_tasks")) {
            throw new Error("no such table: async_tasks");
          }
          if (sql.includes("usage_records")) {
            throw new Error("no such table: usage_records");
          }
          throw new Error("unexpected run SQL: " + sql);
        },
        async all<T>() {
          if (sql.includes("credential_usage_counters")) {
            return { results: [] as T[] };
          }
          if (sql.includes("async_tasks")) {
            throw new Error("no such table: async_tasks");
          }
          if (sql.includes("usage_records")) {
            throw new Error("no such table: usage_records");
          }
          return { results: [] as T[] };
        }
      };
      return statement;
    }
  };
}

function createEnv(storeOutput: boolean | undefined): Env {
  const apiKeyRow: Record<string, unknown> = {
    id: "key_1",
    organization_id: "org_1",
    user_id: "user_1",
    name: "测试密钥",
    key_hash: "hash",
    key_prefix: "tvai_",
    allowed_models: null,
    status: "active",
    expires_at: null,
    last_used_at: null,
    created_at: "2027-01-01T00:00:00.000Z",
    updated_at: "2027-01-01T00:00:00.000Z",
    encrypted_key: null,
    encrypted_key_iv: null
  };
  if (storeOutput !== undefined) {
    apiKeyRow.store_output = storeOutput ? 1 : 0;
  }
  return {
    DB: createFakeDb(apiKeyRow),
    TEST_API_KEY: "test-key",
    TASK_QUEUE: { send: async () => {} }
  } as unknown as Env;
}

async function call(env: Env, method: string, path: string, body?: unknown): Promise<Response> {
  return routeRequest(
    new Request("http://localhost:3000" + path, {
      method,
      headers: {
        Authorization: "Bearer tvai_test_key",
        "Content-Type": "application/json"
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    }),
    env,
    "test-request"
  );
}

test("resolveStoreOutput：显式参数优先于 Key 设置，Key 设置优先于默认转存", () => {
  assert.equal(resolveStoreOutput(undefined, { store_output: true }), true);
  assert.equal(resolveStoreOutput(undefined, { store_output: false }), false);
  assert.equal(resolveStoreOutput(undefined, {}), true);
  assert.equal(resolveStoreOutput(false, { store_output: true }), false);
  assert.equal(resolveStoreOutput(true, { store_output: false }), true);
});

test("POST /v1/tasks：Key 设置不转存时默认直返上游链接，显式 store_output 仍可覆盖", async () => {
  const env = createEnv(false);

  const defaulted = await call(env, "POST", "/v1/tasks", {
    type: "image",
    model: "image-model",
    input: { prompt: "一只猫" }
  });
  assert.equal(defaulted.status, 202);
  const defaultedTask = await defaulted.json() as any;
  assert.equal(defaultedTask.store_output, false);

  const overridden = await call(env, "POST", "/v1/tasks", {
    type: "image",
    model: "image-model",
    input: { prompt: "一只猫" },
    store_output: true
  });
  assert.equal(overridden.status, 202);
  assert.equal((await overridden.json() as any).store_output, true);
});

test("POST /v1/tasks：Key 默认转存（含未设置该字段的旧 Key），显式 false 优先", async () => {
  for (const storeOutput of [true, undefined]) {
    const env = createEnv(storeOutput);

    const defaulted = await call(env, "POST", "/v1/tasks", {
      type: "image",
      model: "image-model",
      input: { prompt: "一只猫" }
    });
    assert.equal(defaulted.status, 202);
    assert.equal((await defaulted.json() as any).store_output, true);

    const overridden = await call(env, "POST", "/v1/tasks", {
      type: "image",
      model: "image-model",
      input: { prompt: "一只猫" },
      store_output: false
    });
    assert.equal(overridden.status, 202);
    assert.equal((await overridden.json() as any).store_output, false);
  }
});

test("POST /v1/async/images/generations：按 Key 设置兜底并允许显式覆盖", async () => {
  const env = createEnv(false);

  const defaulted = await call(env, "POST", "/v1/async/images/generations", {
    model: "image-model",
    prompt: "一只猫"
  });
  assert.equal(defaulted.status, 202);
  const defaultedTask = await defaulted.json() as any;
  const fetchedDefault = await call(env, "GET", `/v1/tasks/${defaultedTask.id}`);
  assert.equal((await fetchedDefault.json() as any).store_output, false);

  const overridden = await call(env, "POST", "/v1/async/images/generations", {
    model: "image-model",
    prompt: "一只猫",
    store_output: true
  });
  assert.equal(overridden.status, 202);
  const overriddenTask = await overridden.json() as any;
  const fetchedOverridden = await call(env, "GET", `/v1/tasks/${overriddenTask.id}`);
  assert.equal((await fetchedOverridden.json() as any).store_output, true);
});

test("POST /v1/videos：按 Key 设置兜底，并支持显式 store_output", async () => {
  const env = createEnv(true);

  const defaulted = await call(env, "POST", "/v1/videos", {
    model: "video-model",
    prompt: "海面日出",
    seconds: "4",
    size: "1280x720"
  });
  assert.equal(defaulted.status, 200);
  const defaultedTask = await defaulted.json() as any;
  const fetchedDefault = await call(env, "GET", `/v1/tasks/${defaultedTask.id}`);
  assert.equal((await fetchedDefault.json() as any).store_output, true);

  const overridden = await call(env, "POST", "/v1/videos", {
    model: "video-model",
    prompt: "海面日出",
    store_output: false
  });
  assert.equal(overridden.status, 200);
  const overriddenTask = await overridden.json() as any;
  const fetchedOverridden = await call(env, "GET", `/v1/tasks/${overriddenTask.id}`);
  assert.equal((await fetchedOverridden.json() as any).store_output, false);
});
