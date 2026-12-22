/**
 * 模型版本回退路由的端到端测试。
 *
 * 运行方式：
 *   npx esbuild src/routes/model-version-fallback.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/mvf.test.mjs
 *   node --test <tmp>/mvf.test.mjs
 *
 * 覆盖：设置项读取/保存/校验，以及 resolvePublicModelAlias 在 off/latest/oldest/random
 * 四种模式下的回退结果（含模型组别名不被版本回退抢走）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Env, GatewayConfig } from "../types.ts";
import { handleAdminRequest } from "./admin.ts";
import { resolvePublicModelAlias } from "../config.ts";

const ADMIN_TOKEN = "test-admin-token";

function createFakeDb() {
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
          if (sql.includes("SELECT settings_json FROM site_settings")) {
            return (settingsJson ? { settings_json: settingsJson } : null) as T;
          }
          throw new Error("unexpected first SQL: " + sql);
        },
        async run() {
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
        { alias: "gpt-6.1-astra", provider_model: "gpt-6.1-astra", modality: "text", status: "active" },
        { alias: "gpt-6.2-astra", provider_model: "gpt-6.2-astra", modality: "text", status: "active" },
        { alias: "gpt-6.3-astra", provider_model: "gpt-6.3-astra", modality: "text", status: "active" },
        { alias: "gpt-6.3-nova", provider_model: "gpt-6.3-nova", modality: "text", status: "active" }
      ]
    }
  ],
  model_groups: [
    {
      alias: "tier:std",
      modality: "text",
      members: [{ alias: "gpt-6.1-astra" }]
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

test("设置项：版本回退默认 off，可保存与重置", async () => {
  const { db, getSettings } = createFakeDb();
  const env = { ADMIN_TOKEN, DB: db } as unknown as Env;

  const initial = await callAdmin(env, "GET", "/admin/api/settings");
  assert.equal(initial.status, 200);
  assert.equal(initial.data.settings.model_version_fallback, "off");

  const saved = await callAdmin(env, "PUT", "/admin/api/settings", { model_version_fallback: "latest" });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.settings.model_version_fallback, "latest");
  assert.equal(getSettings()?.model_version_fallback, "latest");

  await assert.rejects(
    () => callAdmin(env, "PUT", "/admin/api/settings", { model_version_fallback: "newest" }),
    /model_version_fallback/
  );

  const reset = await callAdmin(env, "PUT", "/admin/api/settings", { model_version_fallback: null });
  assert.equal(reset.status, 200);
  assert.equal(reset.data.settings.model_version_fallback, "off");
});

test("解析：不存在时按 latest/oldest/random 路由到同族其它版本", () => {
  const requested = "gpt-6.0-astra";

  const off = resolvePublicModelAlias(CONFIG, requested);
  assert.equal(off, undefined);

  const latest = resolvePublicModelAlias(CONFIG, requested, { versionFallbackMode: "latest" });
  assert.equal(latest?.resolvedAlias, "gpt-6.3-astra");
  assert.equal(latest?.requestedAlias, requested);
  assert.equal(latest?.versionFallbackAlias, "gpt-6.3-astra");

  const oldest = resolvePublicModelAlias(CONFIG, requested, { versionFallbackMode: "oldest" });
  assert.equal(oldest?.resolvedAlias, "gpt-6.1-astra");

  const random = resolvePublicModelAlias(CONFIG, requested, { versionFallbackMode: "random" });
  assert.ok(["gpt-6.1-astra", "gpt-6.2-astra", "gpt-6.3-astra"].includes(random?.resolvedAlias ?? ""));
});

test("解析：目录里没有同族版本时仍然报不存在", () => {
  const resolved = resolvePublicModelAlias(CONFIG, "claude-4-sonnet", { versionFallbackMode: "latest" });
  assert.equal(resolved, undefined);
});

test("解析：同名族里另一个名字的模型不会被误判为同族", () => {
  // gpt-6.0-nova 的同族只有 gpt-6.3-nova，不能回退到 gpt-6.x-astra
  const resolved = resolvePublicModelAlias(CONFIG, "gpt-6.0-nova", { versionFallbackMode: "latest" });
  assert.equal(resolved?.resolvedAlias, "gpt-6.3-nova");
});

test("解析：模型组别名与已存在的模型保持原有行为", () => {
  const group = resolvePublicModelAlias(CONFIG, "tier:std", { versionFallbackMode: "latest" });
  assert.equal(group?.resolvedAlias, "gpt-6.1-astra");
  assert.equal(group?.versionFallbackAlias, undefined);

  const existing = resolvePublicModelAlias(CONFIG, "gpt-6.2-astra", { versionFallbackMode: "latest" });
  assert.equal(existing?.resolvedAlias, "gpt-6.2-astra");
  assert.equal(existing?.versionFallbackAlias, undefined);
});
