import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isAsyncTaskModality,
  isChatModality,
  normalizeModality
} from "./modality.ts";
import { defaultModelInputTypes, defaultModelOutputTypes } from "./model-media.ts";

test("normalizeModality：旧版媒体模态自动归一为能力模态", () => {
  assert.equal(normalizeModality("text"), "llm");
  assert.equal(normalizeModality("text", { upstream_type: "Embedding" }), "embedding");
  assert.equal(normalizeModality("text", { upstream_type: "Translation" }), "translation");
  assert.equal(normalizeModality("image"), "image_generation");
  assert.equal(normalizeModality("video"), "video_generation");
  assert.equal(normalizeModality("file"), "file");
  assert.equal(normalizeModality("audio", { input_types: ["audio"], output_types: ["text"] }), "asr");
  assert.equal(normalizeModality("audio", { input_types: ["text"], output_types: ["audio"] }), "tts");
  assert.equal(normalizeModality("audio", { provider_model: "cosyvoice-tts" }), "tts");
  assert.equal(normalizeModality("bogus"), undefined);
  assert.equal(normalizeModality("llm"), "llm");
});

test("模态能力判断：chat 与异步任务分组", () => {
  assert.equal(isChatModality("llm"), true);
  assert.equal(isChatModality("translation"), true);
  assert.equal(isChatModality("ocr"), true);
  assert.equal(isChatModality("embedding"), false);
  assert.equal(isAsyncTaskModality("image_generation"), true);
  assert.equal(isAsyncTaskModality("video_generation"), true);
  assert.equal(isAsyncTaskModality("music_generation"), true);
  assert.equal(isAsyncTaskModality("file"), true);
  assert.equal(isAsyncTaskModality("asr"), false);
});

test("默认输入/输出媒体类型按能力模态推断", () => {
  assert.deepEqual(defaultModelInputTypes("llm"), ["text"]);
  assert.deepEqual(defaultModelOutputTypes("llm"), ["text"]);
  assert.deepEqual(defaultModelInputTypes("decision"), ["text"]);
  assert.deepEqual(defaultModelOutputTypes("decision"), ["text"]);
  assert.deepEqual(defaultModelInputTypes("embedding"), ["text"]);
  assert.deepEqual(defaultModelOutputTypes("embedding"), ["text"]);
  assert.deepEqual(defaultModelInputTypes("translation"), ["text"]);
  assert.deepEqual(defaultModelOutputTypes("translation"), ["text"]);
  assert.deepEqual(defaultModelInputTypes("ocr"), ["image"]);
  assert.deepEqual(defaultModelOutputTypes("ocr"), ["text"]);
  assert.deepEqual(defaultModelInputTypes("image_generation"), ["text"]);
  assert.deepEqual(defaultModelInputTypes("image_generation", "both"), ["text", "image"]);
  assert.deepEqual(defaultModelOutputTypes("image_generation"), ["image"]);
  assert.deepEqual(defaultModelInputTypes("video_generation"), ["text"]);
  assert.deepEqual(defaultModelOutputTypes("video_generation"), ["video"]);
  assert.deepEqual(defaultModelInputTypes("music_generation"), ["text"]);
  assert.deepEqual(defaultModelOutputTypes("music_generation"), ["audio"]);
  assert.deepEqual(defaultModelInputTypes("asr"), ["audio"]);
  assert.deepEqual(defaultModelOutputTypes("asr"), ["text"]);
  assert.deepEqual(defaultModelInputTypes("tts"), ["text"]);
  assert.deepEqual(defaultModelOutputTypes("tts"), ["audio"]);
  assert.deepEqual(defaultModelInputTypes("file"), ["file"]);
  assert.deepEqual(defaultModelOutputTypes("file"), ["file"]);
});
