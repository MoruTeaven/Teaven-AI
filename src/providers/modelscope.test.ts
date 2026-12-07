/**
 * ModelScope 插件请求构造与状态映射回归测试。
 *
 * 运行方式：
 *   npx esbuild src/providers/modelscope.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/modelscope.test.mjs
 *   node --test <tmp>/modelscope.test.mjs
 *
 * 重点覆盖三处容易出问题的上游差异：
 * 1. 创建生图任务必须带 `X-ModelScope-Async-Mode`，且只返回 task_id。
 * 2. 轮询必须带 `X-ModelScope-Task-Type`，结果在 `output_images`。
 * 3. 平台标准字段到魔搭字段的映射（size / guidance / image_url）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AsyncTaskRecord, Env, ImageGenerationRequest, ProviderRouteConfig } from "../types";
import type { ProviderRequestContext } from "./types";
import { createModelScopePlugin } from "./modelscope.ts";

interface FetchCall {
  url: string;
  init: RequestInit;
}

interface FetchMock {
  calls: FetchCall[];
  restore: () => void;
}

function installFetchMock(responder: (call: FetchCall) => Response): FetchMock {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const call: FetchCall = { url, init: init ?? {} };
    calls.push(call);
    return responder(call);
  }) as typeof fetch;

  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    }
  };
}

function createContext(overrides?: {
  baseUrl?: string;
  providerModel?: string;
  modality?: ProviderRouteConfig["modality"];
  config?: Record<string, unknown>;
}): ProviderRequestContext {
  const baseUrl = overrides?.baseUrl ?? "https://api-inference.modelscope.cn/v1";
  const route: ProviderRouteConfig = {
    upstream_id: "up_modelscope",
    plugin_id: "modelscope",
    provider_model: overrides?.providerModel ?? "Qwen/Qwen-Image",
    base_url: baseUrl,
    credential_id: "env:MODELSCOPE_API_KEY",
    config: overrides?.config,
    modality: overrides?.modality ?? "image"
  };

  return {
    env: {} as Env,
    request_id: "req_test",
    route,
    credential: {
      id: "env:MODELSCOPE_API_KEY",
      plugin_id: "modelscope",
      api_key: "test-token",
      base_url: baseUrl
    }
  };
}

function createAdapter() {
  return createModelScopePlugin({} as Env).createAdapter({} as Env);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function header(call: FetchCall, name: string): string | undefined {
  const headers = call.init.headers as Record<string, string> | undefined;
  if (!headers) return undefined;
  const matchedKey = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
  return matchedKey ? headers[matchedKey] : undefined;
}

function body(call: FetchCall): Record<string, unknown> {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>;
}

test("提交生图任务：根域名、/v1、完整端点都归一为 /v1/images/generations", async () => {
  const baseUrls = [
    "https://api-inference.modelscope.cn",
    "https://api-inference.modelscope.cn/",
    "https://api-inference.modelscope.cn/v1",
    "https://api-inference.modelscope.cn/v1/images/generations"
  ];

  for (const baseUrl of baseUrls) {
    const mock = installFetchMock(() => jsonResponse({ task_id: "task_abc" }));
    try {
      const response = await createAdapter().imageGenerations(
        { model: "Qwen-Image", prompt: "a cat" } as ImageGenerationRequest,
        createContext({ baseUrl })
      );

      assert.equal(mock.calls.length, 1, `base_url ${baseUrl} 应只发一次请求`);
      assert.equal(mock.calls[0].url, "https://api-inference.modelscope.cn/v1/images/generations");
      assert.equal(header(mock.calls[0], "X-ModelScope-Async-Mode"), "true");
      assert.equal(header(mock.calls[0], "Authorization"), "Bearer test-token");
      assert.equal(response.status, 202);

      const payload = (await response.json()) as Record<string, unknown>;
      assert.equal(payload.id, "task_abc");
      assert.equal(payload.status, "queued");
      assert.equal(payload.provider_execution_mode, "async_polling");
    } finally {
      mock.restore();
    }
  }
});

test("提交生图任务：平台标准字段映射为魔搭字段", async () => {
  const mock = installFetchMock(() => jsonResponse({ task_id: "task_abc" }));
  try {
    await createAdapter().imageGenerations(
      {
        model: "Qwen-Image",
        prompt: "a golden cat",
        width: 1024,
        height: 768,
        steps: 20,
        guidance_scale: 4,
        negative_prompt: "blurry",
        seed: 1777,
        image: "https://example.com/ref.png",
        image_count: 2,
        n: 2,
        mask: "https://example.com/mask.png",
        strength: 0.5,
        response_format: "url"
      } as ImageGenerationRequest,
      createContext()
    );

    const payload = body(mock.calls[0]);
    assert.equal(payload.model, "Qwen/Qwen-Image");
    assert.equal(payload.prompt, "a golden cat");
    assert.equal(payload.size, "1024x768");
    assert.equal(payload.steps, 20);
    assert.equal(payload.guidance, 4);
    assert.equal(payload.negative_prompt, "blurry");
    assert.equal(payload.seed, 1777);
    assert.equal(payload.image_url, "https://example.com/ref.png");
    // 上游不认识的网关字段不能泄漏出去
    assert.equal(payload.width, undefined);
    assert.equal(payload.height, undefined);
    assert.equal(payload.n, undefined);
    assert.equal(payload.image_count, undefined);
    assert.equal(payload.mask, undefined);
    assert.equal(payload.strength, undefined);
    assert.equal(payload.response_format, undefined);
  } finally {
    mock.restore();
  }
});

test("提交生图任务：多张参考图以数组下发 image_url", async () => {
  const mock = installFetchMock(() => jsonResponse({ task_id: "task_abc" }));
  try {
    await createAdapter().imageGenerations(
      {
        model: "Qwen-Image-Edit",
        prompt: "combine them",
        image: ["https://example.com/a.png", "https://example.com/b.png"]
      } as ImageGenerationRequest,
      createContext()
    );

    const payload = body(mock.calls[0]);
    assert.deepEqual(payload.image_url, ["https://example.com/a.png", "https://example.com/b.png"]);
  } finally {
    mock.restore();
  }
});

test("提交阶段上游直接判 FAILED 时报错，不返回假 task_id", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({ task_id: "task_dead", task_status: "FAILED", errors: { code: 429, message: "quota exceeded" } })
  );
  try {
    await assert.rejects(
      () =>
        createAdapter().imageGenerations(
          { model: "Qwen-Image", prompt: "a cat" } as ImageGenerationRequest,
          createContext()
        ),
      /quota exceeded/
    );
  } finally {
    mock.restore();
  }
});

test("轮询 SUCCEED：带 task type 头并返回 output_images", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({
      task_id: "task_abc",
      task_status: "SUCCEED",
      output_images: ["https://cdn.example.com/1.png", "https://cdn.example.com/2.png"]
    })
  );
  try {
    const result = await createAdapter().pollTask("task_abc", {} as AsyncTaskRecord, createContext());

    assert.equal(mock.calls[0].url, "https://api-inference.modelscope.cn/v1/tasks/task_abc");
    assert.equal(header(mock.calls[0], "X-ModelScope-Task-Type"), "image_generation");
    assert.equal(result.status, "succeeded");
    assert.equal(result.output?.length, 2);
    assert.equal(result.output?.[0].url, "https://cdn.example.com/1.png");
    assert.equal(result.output?.[0].source, "upstream");
  } finally {
    mock.restore();
  }
});

test("轮询 FAILED：把上游 errors 映射到任务错误", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({ task_id: "task_abc", task_status: "FAILED", errors: { code: 429, message: "rate limited" } })
  );
  try {
    const result = await createAdapter().pollTask("task_abc", {} as AsyncTaskRecord, createContext());
    assert.equal(result.status, "failed");
    assert.match(String((result.error as { message?: string }).message), /rate limited/);
  } finally {
    mock.restore();
  }
});

test("轮询 PENDING 映射为 queued，RUNNING 映射为 running", async () => {
  for (const [providerStatus, expected] of [
    ["PENDING", "queued"],
    ["RUNNING", "running"]
  ] as const) {
    const mock = installFetchMock(() => jsonResponse({ task_id: "task_abc", task_status: providerStatus }));
    try {
      const result = await createAdapter().pollTask("task_abc", {} as AsyncTaskRecord, createContext());
      assert.equal(result.status, expected);
      assert.equal(result.provider_status, providerStatus);
    } finally {
      mock.restore();
    }
  }
});

test("轮询 HTTP 4xx 判失败，5xx 继续轮询", async () => {
  const unauthorized = installFetchMock(() => jsonResponse({ code: 401, message: "invalid token" }, 401));
  try {
    const result = await createAdapter().pollTask("task_abc", {} as AsyncTaskRecord, createContext());
    assert.equal(result.status, "failed");
    assert.equal(result.http_status, 401);
  } finally {
    unauthorized.restore();
  }

  const serverError = installFetchMock(() => jsonResponse({ message: "bad gateway" }, 502));
  try {
    const result = await createAdapter().pollTask("task_abc", {} as AsyncTaskRecord, createContext());
    assert.equal(result.status, "running");
    assert.equal(result.http_status, 502);
  } finally {
    serverError.restore();
  }
});

test("文本转发：根域名补 /v1，model 以 provider_model 为准，流式原样透传", async () => {
  const mock = installFetchMock(() => new Response("data: {}\n\n", { status: 200 }));
  try {
    const response = await createAdapter().chatCompletions(
      { model: "Qwen3.5-35B-A3B", messages: [{ role: "user", content: "hi" }], stream: true },
      createContext({ baseUrl: "https://api-inference.modelscope.cn", providerModel: "Qwen/Qwen3.5-35B-A3B", modality: "text" })
    );

    assert.equal(mock.calls[0].url, "https://api-inference.modelscope.cn/v1/chat/completions");
    assert.equal(header(mock.calls[0], "Authorization"), "Bearer test-token");
    assert.equal(body(mock.calls[0]).model, "Qwen/Qwen3.5-35B-A3B");
    assert.equal(body(mock.calls[0]).stream, true);
    assert.equal(response.headers.get("Content-Type"), "text/event-stream; charset=utf-8");
  } finally {
    mock.restore();
  }
});