/**
 * OpenAI 兼容插件「拉取模型列表」回归测试。
 *
 * 运行方式：
 *   npx esbuild src/providers/openai-compatible.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/oai.test.mjs
 *   node --test <tmp>/oai.test.mjs
 *
 * 覆盖：`GET {base}/models` 的 `{ data: [{ id, owned_by }] }` 归一，
 * base_url 缺省时回退官方地址，凭证缺失报 503。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Env, ProviderModelInfo } from "../types";
import type { ProviderRequestContext } from "./types";
import { createOpenAICompatiblePlugin } from "./openai-compatible";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function installFetchMock(responder: (call: FetchCall) => Response) {
  const original = globalThis.fetch;
  const calls: FetchCall[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init: init ?? {} });
    return responder({ url, init: init ?? {} });
  }) as typeof fetch;

  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    }
  };
}

function createContext(baseUrl?: string): ProviderRequestContext {
  return {
    env: {} as Env,
    request_id: "req_test",
    route: {
      upstream_id: "up_oai",
      plugin_id: "openai-compatible",
      provider_model: "gpt-4o-mini",
      base_url: baseUrl,
      credential_id: "env:OPENAI_API_KEY",
      modality: "text"
    },
    credential: {
      id: "env:OPENAI_API_KEY",
      plugin_id: "openai-compatible",
      api_key: "test-key",
      base_url: baseUrl
    }
  };
}

test("拉取模型列表：归一 data[].id / owned_by", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({ data: [{ id: "gpt-4o-mini", owned_by: "openai" }, { id: "gpt-4.1-mini" }] })
  );
  try {
    const models: ProviderModelInfo[] = await createOpenAICompatiblePlugin({} as Env).createAdapter({} as Env).listModels!(
      createContext("https://api.example.com/v1")
    );

    assert.equal(mock.calls[0].url, "https://api.example.com/v1/models");
    const headers = mock.calls[0].init.headers as Record<string, string>;
    assert.equal(headers["Authorization"], "Bearer test-key");
    assert.deepEqual(models, [
      { id: "gpt-4o-mini", owned_by: "openai" },
      { id: "gpt-4.1-mini" }
    ]);
  } finally {
    mock.restore();
  }
});

test("拉取模型列表：保留上游名称、描述、上下文长度与价格等元数据", async () => {
  const mock = installFetchMock(() =>
    jsonResponse({
      data: [
        {
          id: "moonshotai/kimi-k3.2-flash",
          name: "MoonshotAI: Kimi K3.2 Flash",
          description: "fast multimodal model",
          context_length: 1048576,
          pricing: { prompt: "0.0000003", completion: "0.0000012", input_cache_read: "0.000000006" },
          architecture: {
            modality: "text+image+video->text",
            input_modalities: ["text", "image", "video"],
            output_modalities: ["text"]
          },
          supported_parameters: ["tools", "temperature"]
        }
      ]
    })
  );
  try {
    const models = await createOpenAICompatiblePlugin({} as Env).createAdapter({} as Env).listModels!(
      createContext("https://api.example.com/v1")
    );

    assert.equal(models.length, 1);
    assert.equal(models[0].id, "moonshotai/kimi-k3.2-flash");
    assert.equal(models[0].name, "MoonshotAI: Kimi K3.2 Flash");
    assert.equal(models[0].description, "fast multimodal model");
    assert.equal(models[0].context_length, 1048576);
    assert.deepEqual(models[0].pricing, { prompt: "0.0000003", completion: "0.0000012", input_cache_read: "0.000000006" });
    assert.deepEqual(models[0].supported_parameters, ["tools", "temperature"]);
    assert.equal(models[0].modality, "text");
    assert.deepEqual(models[0].input_types, ["text", "image", "video"]);
    assert.deepEqual(models[0].output_types, ["text"]);
    assert.equal(models[0].type_label, "text+image+video->text");
  } finally {
    mock.restore();
  }
});

test("拉取模型列表：base_url 缺省回退官方地址", async () => {
  const mock = installFetchMock(() => jsonResponse({ data: [] }));
  try {
    await createOpenAICompatiblePlugin({} as Env).createAdapter({} as Env).listModels!(createContext());

    assert.equal(mock.calls[0].url, "https://api.openai.com/v1/models");
  } finally {
    mock.restore();
  }
});

test("拉取模型列表：凭证缺失报 503", async () => {
  const context = createContext("https://api.example.com/v1");
  context.credential.api_key = undefined;

  await assert.rejects(
    () => createOpenAICompatiblePlugin({} as Env).createAdapter({} as Env).listModels!(context),
    /Provider API key is missing/
  );
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}
