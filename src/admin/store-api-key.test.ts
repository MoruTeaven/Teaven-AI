/**
 * API Key 转存设置的存储层回归测试：默认转存、可关闭、旧数据兼容。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAdminApiKey, getAdminApiKey, saveAdminApiKey } from "../admin/store.ts";
import type { Env } from "../types.ts";

function createCapturingDb() {
  const inserts: Array<{ sql: string; args: unknown[] }> = [];
  let row: Record<string, unknown> | null = null;
  const db = {
    prepare(sql: string) {
      const statement = {
        args: [] as unknown[],
        bind(...args: unknown[]) {
          statement.args = args;
          return statement;
        },
        async run() {
          if (!sql.includes("INSERT INTO api_keys")) {
            throw new Error("unexpected run SQL: " + sql);
          }
          inserts.push({ sql, args: statement.args });
          const args = statement.args;
          row = {
            id: args[0],
            organization_id: args[1],
            user_id: args[2],
            name: args[3],
            key_hash: args[4],
            key_prefix: args[5],
            encrypted_key: args[6],
            encrypted_key_iv: args[7],
            allowed_models: args[8],
            store_output: args[9],
            status: args[10],
            expires_at: args[11],
            last_used_at: args[12],
            created_at: args[13],
            updated_at: args[14]
          };
          return { results: [], meta: { changes: 1 } };
        },
        async first<T>() {
          if (sql.includes("SELECT * FROM api_keys WHERE id")) {
            return row as T;
          }
          throw new Error("unexpected first SQL: " + sql);
        }
      };
      return statement;
    }
  };
  return { db, inserts };
}

test("createAdminApiKey：store_output 默认 true，可显式设为 false 并持久化", async () => {
  const { db, inserts } = createCapturingDb();
  const env = { DB: db, ADMIN_TOKEN: "test-admin-token" } as unknown as Env;

  const created = await createAdminApiKey(env, {
    organization_id: "org_1",
    user_id: "user_1",
    name: "默认密钥"
  });
  assert.equal(created.apiKey.store_output, true);
  assert.ok(inserts[0].sql.includes("store_output"));
  assert.equal(inserts[0].args[9], 1);

  const fetched = await getAdminApiKey(env, created.apiKey.id);
  assert.equal(fetched?.store_output, true);

  const createdFalse = await createAdminApiKey(env, {
    organization_id: "org_1",
    user_id: "user_1",
    name: "不转存",
    store_output: false
  });
  assert.equal(createdFalse.apiKey.store_output, false);
  assert.equal(inserts[1].args[9], 0);
});

test("saveAdminApiKey：编辑已有 Key 的转存开关后落库", async () => {
  const { db, inserts } = createCapturingDb();
  const env = { DB: db, ADMIN_TOKEN: "test-admin-token" } as unknown as Env;

  const created = await createAdminApiKey(env, {
    organization_id: "org_1",
    user_id: "user_1",
    name: "可编辑密钥"
  });
  const key = await getAdminApiKey(env, created.apiKey.id);
  assert.ok(key);
  key!.store_output = false;
  await saveAdminApiKey(env, key!);

  assert.equal(inserts.length, 2);
  assert.equal(inserts[1].args[9], 0);
  assert.equal((await getAdminApiKey(env, key!.id))?.store_output, false);
});
