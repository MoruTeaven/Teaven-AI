/**
 * 上游模型条目归一与类型推断回归测试。
 *
 * 运行方式：
 *   npx esbuild src/providers/model-info.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/model-info.test.mjs
 *   node --test <tmp>/model-info.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { inferModelTypeFromLabel, normalizeProviderModelInfo, providerModelMeta } from "./model-info.ts";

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
