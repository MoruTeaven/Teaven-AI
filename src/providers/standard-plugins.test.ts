/**
 * DeepL 翻译与 ElevenLabs 音乐插件适配测试。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Env, TranslationRequest, MusicGenerationRequest } from "../types";
import type { ProviderRequestContext } from "./types";
import { createDeepLPlugin } from "./deepl";
import { createElevenLabsPlugin } from "./elevenlabs";

function createContext(pluginId: string, providerModel: string, baseUrl: string): ProviderRequestContext {
  return {
    env: {} as Env,
    request_id: "req_test",
    route: {
      upstream_id: "up1",
      plugin_id: pluginId,
      provider_model: providerModel,
      base_url: baseUrl,
      credential_id: "env:TEST_API_KEY",
      modality: pluginId === "deepl" ? "translation" : "music_generation"
    },
    credential: {
      id: "env:TEST_API_KEY",
      plugin_id: pluginId,
      api_key: "test-key",
      base_url: baseUrl
    }
  };
}

test("DeepL 插件：POST /v2/translate + DeepL-Auth-Key", async () => {
  const original = globalThis.fetch;
  let callUrl = "";
  let callHeaders: Headers | undefined;
  let callBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    callUrl = String(input);
    callHeaders = new Headers(init?.headers);
    callBody = JSON.parse(String(init?.body || "{}"));
    return new Response(JSON.stringify({ translations: [{ detected_source_language: "EN", text: "你好" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }) as typeof fetch;
  try {
    const context = createContext("deepl", "deepl", "https://api.deepl.com");
    const response = await createDeepLPlugin({} as Env).createAdapter({} as Env).translate!(
      { text: "hello", target_lang: "ZH", model: "tr-model" } as TranslationRequest,
      context
    );
    assert.equal(callUrl, "https://api.deepl.com/v2/translate");
    assert.equal(callHeaders?.get("Authorization"), "DeepL-Auth-Key test-key");
    assert.equal(callBody?.text, "hello");
    assert.equal(callBody?.target_lang, "ZH");
    assert.equal("model" in (callBody || {}), false);
    assert.equal((await response.json() as any).translations[0].text, "你好");
  } finally {
    globalThis.fetch = original;
  }
});

test("ElevenLabs 插件：POST /music + xi-api-key，返回音频二进制", async () => {
  const original = globalThis.fetch;
  let callUrl = "";
  let callHeaders: Headers | undefined;
  let callBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    callUrl = String(input);
    callHeaders = new Headers(init?.headers);
    callBody = JSON.parse(String(init?.body || "{}"));
    return new Response(new Uint8Array([4, 5, 6]), {
      status: 200,
      headers: { "Content-Type": "audio/mpeg" }
    });
  }) as typeof fetch;
  try {
    const context = createContext("elevenlabs", "music_v1", "https://api.elevenlabs.io/v1");
    const response = await createElevenLabsPlugin({} as Env).createAdapter({} as Env).musicGenerations!(
      { model: "music-model", prompt: "钢琴曲", music_length_ms: 30000 } as MusicGenerationRequest,
      context
    );
    assert.equal(callUrl, "https://api.elevenlabs.io/v1/music");
    assert.equal(callHeaders?.get("xi-api-key"), "test-key");
    assert.equal(callBody?.model_id, "music_v1");
    assert.equal(callBody?.prompt, "钢琴曲");
    assert.equal("model" in (callBody || {}), false);
    assert.equal(response.headers.get("Content-Type"), "audio/mpeg");
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([4, 5, 6]));
  } finally {
    globalThis.fetch = original;
  }
});
