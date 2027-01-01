/**
 * 新增模态标准接口回归测试：
 * - POST /v1/translate（DeepL 兼容）
 * - POST /v1/ocr（Mistral OCR 兼容）
 * - POST /v1/music（ElevenLabs Music 兼容）
 * - POST/GET/DELETE /v1/videos（OpenAI Videos 兼容，走异步任务）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { routeRequest } from "../index.ts";
import { processTask } from "../tasks/processor.ts";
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
        { alias: "decision-model", provider_model: "gpt-6-luna", modality: "decision", status: "active" },
        { alias: "tr-model", provider_model: "deepl-model", modality: "translation", status: "active" },
        { alias: "ocr-model", provider_model: "mistral-ocr-latest", modality: "ocr", status: "active" },
        { alias: "music-model", provider_model: "music_v1", modality: "music_generation", status: "active" },
        { alias: "video-model", provider_model: "sora-2", modality: "video_generation", status: "active" }
      ]
    }
  ]
};

function createFakeDb() {
  const configJson = JSON.stringify(CONFIG);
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
            return null;
          }
          if (sql.includes("async_tasks")) {
            throw new Error("no such table: async_tasks");
          }
          throw new Error("unexpected first SQL: " + sql);
        },
        async run() {
          if (sql.includes("usage_records")) {
            throw new Error("no such table: usage_records");
          }
          if (sql.includes("async_tasks")) {
            throw new Error("no such table: async_tasks");
          }
          throw new Error("unexpected run SQL: " + sql);
        },
        async all<T>() {
          if (sql.includes("usage_records")) {
            throw new Error("no such table: usage_records");
          }
          return { results: [] as T[] };
        }
      };
      return statement;
    }
  };
  return db;
}

function createEnv(): Env {
  return {
    DB: createFakeDb(),
    TEST_API_KEY: "test-key",
    DEV_API_KEY: "dev-key",
    TASK_QUEUE: { send: async () => {} }
  } as unknown as Env;
}

async function call(env: Env, method: string, path: string, body?: unknown): Promise<Response> {
  return routeRequest(
    new Request("http://localhost:3000" + path, {
      method,
      headers: {
        Authorization: "Bearer dev-key",
        "Content-Type": "application/json"
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    }),
    env,
    "test-request"
  );
}

test("POST /v1/translate：DeepL 兼容请求与响应", async () => {
  const originalFetch = globalThis.fetch;
  let upstreamBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/translate")) {
      upstreamBody = JSON.parse(String(init?.body || "{}"));
      return new Response(JSON.stringify({
        translations: [{ detected_source_language: "EN", text: "你好" }]
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error("unexpected fetch: " + url);
  }) as typeof fetch;
  try {
    const env = createEnv();
    const response = await call(env, "POST", "/v1/translate", {
      model: "tr-model",
      text: ["hello"],
      target_lang: "ZH"
    });
    assert.equal(response.status, 200);
    const data = await response.json() as any;
    assert.equal(data.translations[0].text, "你好");
    assert.equal(data.translations[0].detected_source_language, "EN");
    assert.deepEqual(upstreamBody?.text, ["hello"]);
    assert.equal(upstreamBody?.target_lang, "ZH");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("POST /v1/decisions：OpenAI Decisions 兼容请求与响应", async () => {
  const originalFetch = globalThis.fetch;
  let upstreamBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/decisions")) {
      upstreamBody = JSON.parse(String(init?.body || "{}"));
      return new Response(JSON.stringify({
        model: "gpt-6-luna",
        answers: [{ type: "predicate", name: "is_urgent", probability: 0.9 }],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 }
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error("unexpected fetch: " + url);
  }) as typeof fetch;
  try {
    const env = createEnv();
    const response = await call(env, "POST", "/v1/decisions", {
      model: "decision-model",
      input: "客户要求退款",
      questions: [{ type: "predicate", instructions: "是否要求退款？", name: "is_urgent" }]
    });
    assert.equal(response.status, 200);
    const data = await response.json() as any;
    assert.equal(data.answers[0].type, "predicate");
    assert.equal(data.answers[0].probability, 0.9);
    assert.equal(upstreamBody?.model, "gpt-6-luna");
    assert.equal(upstreamBody?.input, "客户要求退款");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("POST /v1/systemone：TypeSafe System One / Jev 兼容请求与响应", async () => {
  const originalFetch = globalThis.fetch;
  let upstreamBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/systemone")) {
      upstreamBody = JSON.parse(String(init?.body || "{}"));
      return new Response(JSON.stringify({
        model: "jev-1.13.0",
        answers: { is_urgent: { type: "noul", noul: 0.95 } },
        usage: { input_tokens: 12, output_tokens: 1 }
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error("unexpected fetch: " + url);
  }) as typeof fetch;
  try {
    const env = createEnv();
    const response = await call(env, "POST", "/v1/systemone", {
      model: "decision-model",
      state: { message: "I was charged twice." },
      questions: { is_urgent: { type: "noul", instructions: "Is this urgent?" } }
    });
    assert.equal(response.status, 200);
    const data = await response.json() as any;
    assert.equal(data.answers.is_urgent.type, "noul");
    assert.equal(data.answers.is_urgent.noul, 0.95);
    assert.equal(upstreamBody?.model, "gpt-6-luna");
    assert.deepEqual(upstreamBody?.state, { message: "I was charged twice." });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("POST /v1/ocr：Mistral OCR 兼容请求与响应", async () => {
  const originalFetch = globalThis.fetch;
  let upstreamBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/ocr")) {
      upstreamBody = JSON.parse(String(init?.body || "{}"));
      return new Response(JSON.stringify({
        pages: [{ index: 0, markdown: "# 标题" }]
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    throw new Error("unexpected fetch: " + url);
  }) as typeof fetch;
  try {
    const env = createEnv();
    const response = await call(env, "POST", "/v1/ocr", {
      model: "ocr-model",
      document: { type: "document_url", document_url: "https://example.com/a.pdf" }
    });
    assert.equal(response.status, 200);
    const data = await response.json() as any;
    assert.equal(data.pages[0].markdown, "# 标题");
    assert.equal(upstreamBody?.model, "mistral-ocr-latest");
    assert.deepEqual(upstreamBody?.document, { type: "document_url", document_url: "https://example.com/a.pdf" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("POST /v1/music：ElevenLabs Music 兼容请求并返回音频二进制", async () => {
  const originalFetch = globalThis.fetch;
  let upstreamBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/music")) {
      upstreamBody = JSON.parse(String(init?.body || "{}"));
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" }
      });
    }
    throw new Error("unexpected fetch: " + url);
  }) as typeof fetch;
  try {
    const env = createEnv();
    const response = await call(env, "POST", "/v1/music", {
      model: "music-model",
      prompt: "轻松的钢琴曲",
      music_length_ms: 30000
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "audio/mpeg");
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([1, 2, 3]));
    assert.equal(upstreamBody?.model, "music_v1");
    assert.equal(upstreamBody?.prompt, "轻松的钢琴曲");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("POST /v1/videos：OpenAI Videos 兼容创建/查询/删除", async () => {
  const originalFetch = globalThis.fetch;
  let createBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/videos")) {
      createBody = JSON.parse(String(init?.body || "{}"));
      return new Response(JSON.stringify({
        id: "vid_1",
        object: "video",
        model: "sora-2",
        status: "queued",
        progress: 0
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.endsWith("/videos/vid_1")) {
      return new Response(JSON.stringify({
        id: "vid_1",
        object: "video",
        model: "sora-2",
        status: "completed",
        progress: 100
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url.endsWith("/videos/vid_1/content")) {
      return new Response(new Uint8Array([9, 8, 7]), {
        status: 200,
        headers: { "Content-Type": "video/mp4" }
      });
    }
    throw new Error("unexpected fetch: " + url);
  }) as typeof fetch;
  try {
    const env = createEnv();
    const created = await call(env, "POST", "/v1/videos", {
      model: "video-model",
      prompt: "海面日出",
      seconds: "4",
      size: "1280x720"
    });
    assert.equal(created.status, 200);
    const job = await created.json() as any;
    assert.equal(job.object, "video");
    assert.equal(job.status, "queued");
    assert.equal(job.size, "1280x720");
    assert.equal(job.seconds, "4");
    assert.ok(job.id);

    // 模拟 Queue Consumer：先创建上游任务，再轮询到完成
    await processTask(env, job.id);
    await processTask(env, job.id);
    assert.equal(createBody?.model, "sora-2");
    assert.equal(createBody?.prompt, "海面日出");

    const fetched = await call(env, "GET", `/v1/videos/${job.id}`);
    assert.equal(fetched.status, 200);
    assert.equal((await fetched.json() as any).status, "completed");

    const content = await call(env, "GET", `/v1/videos/${job.id}/content`);
    assert.equal(content.status, 200);
    assert.equal(content.headers.get("Content-Type"), "video/mp4");
    assert.deepEqual(new Uint8Array(await content.arrayBuffer()), new Uint8Array([9, 8, 7]));

    const deleted = await call(env, "DELETE", `/v1/videos/${job.id}`);
    assert.equal(deleted.status, 200);
    assert.equal((await deleted.json() as any).deleted, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
