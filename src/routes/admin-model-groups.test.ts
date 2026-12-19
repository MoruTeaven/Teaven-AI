/**
 * 模型分组持久化回归测试。
 *
 * 运行方式：
 *   npx esbuild src/routes/admin-model-groups.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/model-groups.test.mjs
 *   node --test <tmp>/model-groups.test.mjs
 *
 * 覆盖场景：创建分组后，保存上游、保存模型、批量添加模型、删除未被引用的上/下游或模型，
 * 都不能把 model_groups 从网关配置里丢掉；删除仍被分组引用的模型应被校验拒绝且分组保持完整。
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

async function assertGroupIntact(env: Env, getStored: () => string | undefined, step: string): Promise<void> {
  const listed = await callOk(env, "GET", "/admin/api/model-groups");
  assert.equal(listed.data.length, 1, `${step}: 分组数量`);
  const group = listed.data[0];
  assert.equal(group.alias, "tier:custom1", `${step}: 组别名`);
  assert.equal(group.fallback_member_alias, "m1", `${step}: 回退成员`);
  assert.equal(group.members.length, 2, `${step}: 成员数量`);
  assert.equal(group.members[0].weight, 2, `${step}: 成员 m1 权重`);
  assert.equal(group.members[1].weight, 1, `${step}: 成员 m2 权重`);
  const raw = JSON.parse(getStored() || "{}");
  assert.equal(raw.model_groups?.[0]?.alias, "tier:custom1", `${step}: 持久化 JSON 缺少分组`);
}

test("模型分组在后续模型/上游写操作后仍然保留", async () => {
  const { db, getStored } = createFakeDb();
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  await callOk(env, "POST", "/admin/api/upstreams", {
    upstream: {
      id: "up1",
      name: "U1",
      plugin_id: "openai-compatible",
      base_url: "https://example.com/v1",
      credential_id: "env:TEST_KEY"
    }
  });

  for (const alias of ["m1", "m2", "m3", "m4"]) {
    await callOk(env, "POST", "/admin/api/models", {
      model: {
        upstream_id: "up1",
        alias,
        provider_model: alias,
        modality: "text",
        supports_stream: true,
        status: "active"
      }
    });
  }

  await callOk(env, "POST", "/admin/api/model-groups", {
    group: {
      alias: "tier:custom1",
      name: "自定义组",
      level: "custom",
      modality: "text",
      status: "active",
      description: "regression",
      fallback_member_alias: "m1",
      members: [
        { alias: "m1", weight: 2 },
        { alias: "m2", weight: 1 }
      ]
    }
  });
  await assertGroupIntact(env, getStored, "创建分组后");

  await callOk(env, "PUT", "/admin/api/upstreams/up1", {
    upstream: {
      id: "up1",
      name: "U1 renamed",
      plugin_id: "openai-compatible",
      base_url: "https://example.com/v1",
      credential_id: "env:TEST_KEY"
    }
  });
  await assertGroupIntact(env, getStored, "保存上游后");

  await callOk(env, "PUT", "/admin/api/models/m1", {
    model: {
      upstream_id: "up1",
      alias: "m1",
      provider_model: "m1-renamed",
      modality: "text",
      supports_stream: true,
      status: "active"
    }
  });
  await assertGroupIntact(env, getStored, "保存模型后");

  await callOk(env, "POST", "/admin/api/upstreams/up1/models", {
    models: [{ id: "m5", alias: "m5", modality: "text" }]
  });
  await assertGroupIntact(env, getStored, "批量添加模型后");

  await callOk(env, "DELETE", "/admin/api/models/m4");
  await assertGroupIntact(env, getStored, "删除未引用模型后");

  await callOk(env, "POST", "/admin/api/upstreams", {
    upstream: {
      id: "up2",
      name: "U2 empty",
      plugin_id: "openai-compatible",
      base_url: "https://example.com/v1",
      credential_id: "env:TEST_KEY"
    }
  });
  await assertGroupIntact(env, getStored, "创建第二个上游后");

  await callOk(env, "DELETE", "/admin/api/upstreams/up2");
  await assertGroupIntact(env, getStored, "删除空上游后");

  let rejectedError: unknown;
  try {
    await call(env, "DELETE", "/admin/api/models/m2");
  } catch (error) {
    rejectedError = error;
  }
  assert.ok(rejectedError, "删除被分组引用的模型应被拒绝");
  await assertGroupIntact(env, getStored, "拒绝删除被引用模型后");
});
