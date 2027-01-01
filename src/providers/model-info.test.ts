/**
 * 上游模型条目归一与类型推断回归测试。
 *
 * 运行方式：
 *   npx esbuild src/providers/model-info.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/model-info.test.mjs
 *   node --test <tmp>/model-info.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { inferModelTypeFromId, inferModelTypeFromLabel, normalizeProviderModelInfo, providerModelMeta } from "./model-info.ts";

test("inferModelTypeFromLabel：OpenRouter 箭头式", () => {
  assert.deepEqual(inferModelTypeFromLabel("text+image+video->text"), {
    modality: "llm",
    input_types: ["text", "image", "video"],
    output_types: ["text"]
  });
  assert.deepEqual(inferModelTypeFromLabel("text->image"), {
    modality: "image_generation",
    input_types: ["text"],
    output_types: ["image"]
  });
});

test("inferModelTypeFromLabel：方向式与关键词", () => {
  assert.deepEqual(inferModelTypeFromLabel("Text-to-Image"), {
    modality: "image_generation",
    input_types: ["text"],
    output_types: ["image"]
  });
  assert.deepEqual(inferModelTypeFromLabel("text to speech"), {
    modality: "tts",
    input_types: ["text"],
    output_types: ["audio"]
  });
  assert.deepEqual(inferModelTypeFromLabel("Automatic Speech Recognition"), {
    modality: "asr",
    input_types: ["audio"],
    output_types: ["text"]
  });
  assert.deepEqual(inferModelTypeFromLabel("Text Generation"), {
    modality: "llm",
    input_types: ["text"],
    output_types: ["text"]
  });
  assert.equal(inferModelTypeFromLabel("Object Detection"), undefined);
});

test("inferModelTypeFromLabel：嵌入/翻译/OCR/音乐生成识别为新模态", () => {
  assert.deepEqual(inferModelTypeFromLabel("text-embedding"), {
    modality: "embedding",
    input_types: ["text"],
    output_types: ["text"]
  });
  assert.deepEqual(inferModelTypeFromLabel("machine translation"), {
    modality: "translation",
    input_types: ["text"],
    output_types: ["text"]
  });
  assert.deepEqual(inferModelTypeFromLabel("OCR"), {
    modality: "ocr",
    input_types: ["image"],
    output_types: ["text"]
  });
  assert.deepEqual(inferModelTypeFromLabel("music generation"), {
    modality: "music_generation",
    input_types: ["text"],
    output_types: ["audio"]
  });
  assert.deepEqual(inferModelTypeFromLabel("System One decision model"), {
    modality: "decision",
    input_types: ["text"],
    output_types: ["text"]
  });
  assert.deepEqual(inferModelTypeFromLabel("text->audio"), {
    modality: "tts",
    input_types: ["text"],
    output_types: ["audio"]
  });
});

test("normalizeProviderModelInfo：从 architecture / task 推断网关模态与媒体类型", () => {
  const openRouter = normalizeProviderModelInfo({
    id: "moonshotai/kimi-k3.2-flash",
    name: "Kimi K3.2 Flash",
    architecture: {
      modality: "text+image+video->text",
      input_modalities: ["text", "image", "video"],
      output_modalities: ["text"]
    }
  });
  assert.ok(openRouter);
  assert.equal(openRouter.modality, "llm");
  assert.deepEqual(openRouter.input_types, ["text", "image", "video"]);
  assert.deepEqual(openRouter.output_types, ["text"]);
  assert.equal(openRouter.type_label, "text+image+video->text");
  assert.equal(providerModelMeta(openRouter).upstream_type, "text+image+video->text");

  const cloudflareImage = normalizeProviderModelInfo({
    id: "@cf/stabilityai/stable-diffusion-xl-base-1.0",
    task: { name: "Text-to-Image" }
  });
  assert.ok(cloudflareImage);
  assert.equal(cloudflareImage.modality, "image_generation");
  assert.deepEqual(cloudflareImage.input_types, ["text"]);
  assert.deepEqual(cloudflareImage.output_types, ["image"]);
  assert.equal(cloudflareImage.type_label, "Text-to-Image");

  const noType = normalizeProviderModelInfo({ id: "plain-model", owned_by: "x" });
  assert.ok(noType);
  assert.equal(noType.modality, undefined);
  assert.equal(noType.input_types, undefined);
  assert.equal(noType.type_label, undefined);
});

test("通用 OpenAI 兼容上游（只有 id/owned_by）：按模型 id 兜底识别视频/图片/音频等", () => {
  const videoIds = [
    "wan3.0-video",
    "wan2.7-t2v",
    "doubao-seedance-2-6",
    "kling-v3-omni",
    "viduq4-preview",
    "sora-2",
    "veo3",
    "hailuo-02"
  ];
  for (const id of videoIds) {
    const info = normalizeProviderModelInfo({ id, object: "model", owned_by: "x" });
    assert.ok(info, id);
    assert.equal(info.modality, "video_generation", id);
    assert.deepEqual(info.output_types, ["video"], id);
    assert.equal(info.type_label, undefined, id);
  }

  assert.equal(normalizeProviderModelInfo({ id: "wan2.7-image" })?.modality, "image_generation");
  assert.equal(normalizeProviderModelInfo({ id: "gpt-image-1" })?.modality, "image_generation");
  assert.equal(normalizeProviderModelInfo({ id: "text-embedding-3-large" })?.modality, "embedding");
  assert.equal(normalizeProviderModelInfo({ id: "whisper-large-v3" })?.modality, "asr");
  assert.equal(normalizeProviderModelInfo({ id: "cosyvoice-v2" })?.modality, "tts");
  assert.equal(normalizeProviderModelInfo({ id: "suno-v4" })?.modality, "music_generation");
  assert.equal(normalizeProviderModelInfo({ id: "plain-model" })?.modality, undefined);
});

test("显式类型字段优先于 id 推断", () => {
  const info = normalizeProviderModelInfo({
    id: "kling-video",
    architecture: { modality: "text->text", input_modalities: ["text"], output_modalities: ["text"] }
  });
  assert.ok(info);
  assert.equal(info.modality, "llm");
  assert.equal(info.type_label, "text->text");
  assert.equal(inferModelTypeFromId("kling-video")?.modality, "video_generation");
});
