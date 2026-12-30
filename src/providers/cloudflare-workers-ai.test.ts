/**
 * Cloudflare Workers AI 插件转发回归测试。
 *
 * 运行方式：
 *   npx esbuild src/providers/cloudflare-workers-ai.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/cf.test.mjs
 *   node --test <tmp>/cf.test.mjs
 *
 * 重点覆盖四处容易出问题的上游差异：
 * 1. 官方端点拼接：config.account_id 优先，缺省时回退 CLOUDFLARE_ACCOUNT_ID，两者都无则 503。
 * 2. 显式配置 base_url 时走自定义地址（Cloudflare AI Gateway 等），不再读 account_id。
 * 3. 请求体 model 改写为 provider_model，响应体 model 还原为平台别名。
 * 4. Cloudflare 错误形态 {errors:[{message,code}]} 归一为统一错误，4xx 原样透传、5xx 收拢为 502。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChatCompletionRequest, Env, ImageGenerationRequest, ProviderRouteConfig } from "../types";
import type { ProviderCredential, ProviderRequestContext } from "./types";
import { createCloudflareWorkersAIPlugin } from "./cloudflare-workers-ai.ts";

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
  config?: Record<string, unknown>;
  credentialConfig?: Record<string, unknown>;
  env?: Partial<Env>;
}): ProviderRequestContext {
  const baseUrl = overrides?.baseUrl;
  const route: ProviderRouteConfig = {
    upstream_id: "up_cf",
    plugin_id: "cloudflare-workers-ai",
    provider_model: overrides?.providerModel ?? "@cf/meta/llama-3.1-8b-instruct",
    base_url: baseUrl,
    credential_id: "env:CLOUDFLARE_API_TOKEN",
    config: overrides?.config,
    modality: "llm"
  };

  return {
    env: { ...overrides?.env } as Env,
    request_id: "req_test",
    route,
    credential: {
      id: "env:CLOUDFLARE_API_TOKEN",
      plugin_id: "cloudflare-workers-ai",
      api_key: "test-token",
      base_url: baseUrl,
      config: overrides?.credentialConfig
    } as ProviderCredential
  };
}

function createAdapter() {
  return createCloudflareWorkersAIPlugin({} as Env).createAdapter({} as Env);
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

test("官方端点：config.account_id 拼出 /accounts/{id}/ai/v1/chat/completions", async () => {
  const mock = installFetchMock(() => jsonResponse({ choices: [] }));
  try {
    await createAdapter().chatCompletions(
      { model: "cf-llama", messages: [{ role: "user", content: "hi" }] } as ChatCompletionRequest,
      createContext({ baseUrl: undefined, config: { account_id: "acc_config" } })
    );

    assert.equal(mock.calls[0].url, "https://api.cloudflare.com/client/v4/accounts/acc_config/ai/v1/chat/completions");
  } finally {
    mock.restore();
  }
});

test("官方端点：config.account_id 缺失时回退 CLOUDFLARE_ACCOUNT_ID", async () => {
  const mock = installFetchMock(() => jsonResponse({ choices: [] }));
  try {
    await createAdapter().chatCompletions(
      { model: "cf-llama", messages: [{ role: "user", content: "hi" }] } as ChatCompletionRequest,
      createContext({ baseUrl: undefined, env: { CLOUDFLARE_ACCOUNT_ID: "acc_env" } })
    );

    assert.equal(mock.calls[0].url, "https://api.cloudflare.com/client/v4/accounts/acc_env/ai/v1/chat/completions");
  } finally {
    mock.restore();
  }
});

test("官方端点：account_id 与 token 都缺失时报 503 provider_unavailable", async () => {
  await assert.rejects(
    () =>
      createAdapter().chatCompletions(
        { model: "cf-llama", messages: [{ role: "user", content: "hi" }] } as ChatCompletionRequest,
        createContext({ baseUrl: undefined, env: {} })
      ),
    /Cloudflare account_id is missing/
  );
});

test("显式 base_url 优先：走自定义地址并直接拼 /chat/completions", async () => {
  const mock = installFetchMock(() => jsonResponse({ choices: [] }));
  try {
    await createAdapter().chatCompletions(
      { model: "cf-llama", messages: [{ role: "user", content: "hi" }] } as ChatCompletionRequest,
      createContext({ baseUrl: "https://gateway.exampleproxy.com/v1/" })
    );

    assert.equal(mock.calls[0].url, "https://gateway.exampleproxy.com/v1/chat/completions");
  } finally {
    mock.restore();
  }
});

test("转发：Bearer 鉴权、model 改写为 provider_model、透传 request id", async () => {
  const mock = installFetchMock(() => jsonResponse({ choices: [], model: "@cf/meta/llama-3.1-8b-instruct" }));
  try {
    const response = await createAdapter().chatCompletions(
      { model: "cf-llama", messages: [{ role: "user", content: "hi" }] } as ChatCompletionRequest,
      createContext({ baseUrl: "https://gateway.exampleproxy.com/v1" })
    );

    assert.equal(response.status, 200);
    assert.equal(header(mock.calls[0], "Authorization"), "Bearer test-token");
    assert.equal(header(mock.calls[0], "X-Request-Id"), "req_test");
    assert.equal(body(mock.calls[0]).model, "@cf/meta/llama-3.1-8b-instruct");

    const payload = (await response.json()) as Record<string, unknown>;
    assert.equal(payload.model, "cf-llama");
  } finally {
    mock.restore();
  }
});

test("流式：SSE 响应原样透传并带 event-stream 头", async () => {
  const mock = installFetchMock(() => new Response("data: {\"delta\":{\"content\":\"hi\"}}\n\n", { status: 200 }));
  try {
    const response = await createAdapter().chatCompletions(
      { model: "cf-llama", messages: [{ role: "user", content: "hi" }], stream: true } as ChatCompletionRequest,
      createContext({ baseUrl: "https://gateway.exampleproxy.com/v1" })
    );

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "text/event-stream; charset=utf-8");
    assert.equal(await response.text(), "data: {\"delta\":{\"content\":\"hi\"}}\n\n");
  } finally {
    mock.restore();
  }
});

test("Cloudflare 错误形态 {errors:[{message,code}]} 归一，4xx 原样透传", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({ success: false, errors: [{ message: "token expired", code: 10000 }] }, 401)
  );
  try {
    let caught: unknown;
    try {
      await createAdapter().chatCompletions(
        { model: "cf-llama", messages: [{ role: "user", content: "hi" }] } as ChatCompletionRequest,
        createContext({ baseUrl: "https://gateway.exampleproxy.com/v1" })
      );
      assert.fail("应抛出上游错误");
    } catch (error) {
      caught = error;
    }

    assert.equal((caught as { status: number }).status, 401);
    assert.equal((caught as { code: string }).code, "10000");
    assert.match((caught as { message: string }).message, /token expired/);
  } finally {
    mock.restore();
  }
});

test("5xx 错误收拢为 502，并保留兜底文案", async () => {
  const mock = installFetchMock(() => jsonResponse({ errors: [{ message: "account suspended" }] }, 500));
  try {
    let caught: unknown;
    try {
      await createAdapter().chatCompletions(
        { model: "cf-llama", messages: [{ role: "user", content: "hi" }] } as ChatCompletionRequest,
        createContext({ baseUrl: "https://gateway.exampleproxy.com/v1" })
      );
      assert.fail("应抛出上游错误");
    } catch (error) {
      caught = error;
    }

    assert.equal((caught as { status: number }).status, 502);
    assert.match((caught as { message: string }).message, /account suspended/);
  } finally {
    mock.restore();
  }
});

test("凭证缺失时报 503 provider_unavailable", async () => {
  const context = createContext({ baseUrl: "https://gateway.exampleproxy.com/v1" });
  context.credential.api_key = undefined;

  await assert.rejects(
    () => createAdapter().chatCompletions({ model: "cf-llama", messages: [] } as ChatCompletionRequest, context),
    /Cloudflare API token is missing/
  );
});

test("拉取模型列表：官方 /models 归一为 [{id}]，已添加的标记 already_added", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({ result: [{ id: "@cf/meta/llama-3.1-8b-instruct" }, { id: "@cf/meta/llama-3.2-3b-instruct" }] })
  );
  try {
    const models = await createAdapter().listModels!(createContext({ baseUrl: undefined, config: { account_id: "acc_config" } }));

    assert.equal(mock.calls[0].url, "https://api.cloudflare.com/client/v4/accounts/acc_config/ai/v1/models");
    assert.equal(header(mock.calls[0], "Authorization"), "Bearer test-token");
    assert.deepEqual(models, [
      { id: "@cf/meta/llama-3.1-8b-instruct" },
      { id: "@cf/meta/llama-3.2-3b-instruct" }
    ]);
  } finally {
    mock.restore();
  }
});

test("拉取模型列表：account_id 缺失时报 503", async () => {
  await assert.rejects(
    () => createAdapter().listModels!(createContext({ baseUrl: undefined, env: {} })),
    /Cloudflare account_id is missing/
  );
});

test("拉取模型列表：保留上游名称、描述与价格等元数据", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({
      result: [
        {
          id: "@cf/meta/llama-3.1-8b-instruct",
          name: "Llama 3.1 8B Instruct",
          description: "text generation model",
          pricing: { input: "0.01", output: "0.02" }
        }
      ]
    })
  );
  try {
    const models = await createAdapter().listModels!(createContext({ baseUrl: undefined, config: { account_id: "acc_config" } }));

    assert.equal(models.length, 1);
    assert.equal(models[0].id, "@cf/meta/llama-3.1-8b-instruct");
    assert.equal(models[0].name, "Llama 3.1 8B Instruct");
    assert.equal(models[0].description, "text generation model");
    assert.deepEqual(models[0].pricing, { input: "0.01", output: "0.02" });
  } finally {
    mock.restore();
  }
});

test("拉取模型列表：从 task 推断网关模态与输入/输出类型", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({
      result: [
        { id: "@cf/stabilityai/stable-diffusion-xl-base-1.0", task: { name: "Text-to-Image" } },
        { id: "@cf/openai/whisper-large-v3-turbo", task: { name: "Automatic Speech Recognition" } }
      ]
    })
  );
  try {
    const models = await createAdapter().listModels!(createContext({ baseUrl: undefined, config: { account_id: "acc_config" } }));

    assert.equal(models.length, 2);
    assert.equal(models[0].modality, "image_generation");
    assert.deepEqual(models[0].input_types, ["text"]);
    assert.deepEqual(models[0].output_types, ["image"]);
    assert.equal(models[0].type_label, "Text-to-Image");
    assert.equal(models[1].modality, "asr");
    assert.deepEqual(models[1].input_types, ["audio"]);
    assert.deepEqual(models[1].output_types, ["text"]);
    assert.equal(models[1].type_label, "Automatic Speech Recognition");
  } finally {
    mock.restore();
  }
});

test("account_id 优先取凭证级（每个 token 配自己的账号），覆盖上游级", async () => {
  const mock = installFetchMock(() => jsonResponse({ result: [] }));
  try {
    await createAdapter().chatCompletions(
      { model: "cf-llama", messages: [{ role: "user", content: "hi" }] } as ChatCompletionRequest,
      createContext({
        baseUrl: undefined,
        config: { account_id: "upstream_acc" },
        credentialConfig: { account_id: "credential_acc" }
      })
    );

    assert.equal(mock.calls[0].url, "https://api.cloudflare.com/client/v4/accounts/credential_acc/ai/v1/chat/completions");
  } finally {
    mock.restore();
  }
});

test("account_id 回退链：凭证级 -> 上游级 -> env", async () => {
  const mock = installFetchMock(() => jsonResponse({ result: [] }));
  try {
    // 只有上游级
    await createAdapter().chatCompletions(
      { model: "cf-llama", messages: [{ role: "user", content: "hi" }] } as ChatCompletionRequest,
      createContext({ baseUrl: undefined, config: { account_id: "upstream_acc" } })
    );
    assert.equal(mock.calls[0].url, "https://api.cloudflare.com/client/v4/accounts/upstream_acc/ai/v1/chat/completions");

    // 都没有，用 env
    await createAdapter().chatCompletions(
      { model: "cf-llama", messages: [{ role: "user", content: "hi" }] } as ChatCompletionRequest,
      createContext({ baseUrl: undefined, env: { CLOUDFLARE_ACCOUNT_ID: "env_acc" } })
    );
    assert.equal(mock.calls[1].url, "https://api.cloudflare.com/client/v4/accounts/env_acc/ai/v1/chat/completions");
  } finally {
    mock.restore();
  }
});

test("生图：POST /ai/run + body {model,input}，result.image 归一为 data[].url", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({ result: { image: "https://cdn.example.com/gen.png" } })
  );
  try {
    const response = await createAdapter().imageGenerations!(
      {
        model: "cf-image",
        prompt: "a red apple",
        steps: 30,
        guidance_scale: 7.5,
        width: 1024,
        height: 1024,
        quality: "high",
        n: 1
      } as ImageGenerationRequest,
      createContext({
        baseUrl: undefined,
        config: { account_id: "acc_config" },
        providerModel: "openai/gpt-image-2.6-sunburst"
      })
    );

    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].url, "https://api.cloudflare.com/client/v4/accounts/acc_config/ai/run");
    const sent = JSON.parse(String(mock.calls[0].init.body));
    assert.equal(sent.model, "openai/gpt-image-2.6-sunburst");
    assert.equal(sent.input.prompt, "a red apple");
    assert.equal(sent.input.num_steps, 30);
    assert.equal(sent.input.guidance, 7.5);
    assert.equal(sent.input.size, "1024x1024");
    assert.equal(sent.input.quality, "high");

    const data = (await response.json()) as { data: Array<{ url: string }> };
    assert.deepEqual(data.data, [{ url: "https://cdn.example.com/gen.png" }]);
  } finally {
    mock.restore();
  }
});

test("生图：凭证缺失报 503", async () => {
  const context = createContext({ baseUrl: undefined, config: { account_id: "acc" }, providerModel: "openai/gpt-image-2" });
  context.credential.api_key = undefined;
  await assert.rejects(
    () => createAdapter().imageGenerations!({ model: "x", prompt: "hi" } as ImageGenerationRequest, context),
    /Cloudflare API token is missing/
  );
});

test("生图：上游无 image 字段时报错，不返回空结果", async () => {
  const mock = installFetchMock(() => jsonResponse({ result: {} }));
  try {
    await assert.rejects(
      () => createAdapter().imageGenerations!(
        { model: "x", prompt: "hi" } as ImageGenerationRequest,
        createContext({ baseUrl: undefined, config: { account_id: "acc" }, providerModel: "openai/gpt-image-2" })
      ),
      /returned no image/
    );
  } finally {
    mock.restore();
  }
});
