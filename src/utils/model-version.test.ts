/**
 * 模型版本识别与版本回退选择的单元测试。
 *
 * 运行方式：
 *   npx esbuild src/utils/model-version.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/model-version.test.mjs
 *   node --test <tmp>/model-version.test.mjs
 *
 * 覆盖：族键/版本解析、同族候选列举、最新/最旧/随机/关闭四种选择、模式校验与默认值。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MODEL_VERSION_FALLBACK_MODE,
  MODEL_VERSION_FALLBACK_MODES,
  compareModelVersions,
  isModelVersionFallbackMode,
  listSameFamilyCandidates,
  parseModelVersion,
  resolveModelVersionFallbackMode,
  selectVersionFallback
} from "./model-version.ts";

test("解析：去掉版本段得到族键，版本号统一小写并去掉 v 前缀", () => {
  assert.deepEqual(parseModelVersion("gpt-6.1-astra"), { family: "gpt-astra", version: "6.1" });
  assert.deepEqual(parseModelVersion("gpt-6.3-astra"), { family: "gpt-astra", version: "6.3" });
  assert.deepEqual(parseModelVersion("gpt_6_3_astra"), { family: "gpt-astra", version: "6.3" });
  assert.deepEqual(parseModelVersion("GPT-6.3-ASTRA"), { family: "gpt-astra", version: "6.3" });
  assert.deepEqual(parseModelVersion("model-v2"), { family: "model", version: "2" });
  assert.deepEqual(parseModelVersion("llama-3.1-70b"), { family: "llama-70b", version: "3.1" });
});

test("解析：没有版本段的别名不参与同族判定", () => {
  assert.deepEqual(parseModelVersion("gpt-astra"), { family: undefined, version: undefined });
  assert.deepEqual(parseModelVersion("gpt-6.1"), { family: "gpt", version: "6.1" });
});

test("版本比较：逐级按数字比较，6.10 > 6.9", () => {
  assert.ok(compareModelVersions("6.10", "6.9") > 0);
  assert.ok(compareModelVersions("6.9", "6.10") < 0);
  assert.equal(compareModelVersions("6.3", "6.3"), 0);
  assert.equal(compareModelVersions("6.3", "6.3.0"), 0);
  assert.ok(compareModelVersions("7", "6.99") > 0);
});

test("同族候选：只收版本号不同、其余一致的模型", () => {
  const available = [
    "gpt-6.1-astra",
    "gpt-6.2-astra",
    "gpt-6.3-astra",
    "gpt-6.3-nova",
    "claude-4-sonnet",
    "claude-5-sonnet"
  ];
  assert.deepEqual(listSameFamilyCandidates("gpt-6.1-astra", available), ["gpt-6.2-astra", "gpt-6.3-astra"]);
  assert.deepEqual(listSameFamilyCandidates("gpt-6.3-nova", available), []);
  assert.deepEqual(listSameFamilyCandidates("gpt-astra", available), []);
});

test("选择：latest 取最大版本，oldest 取最小版本", () => {
  const available = ["gpt-6.1-astra", "gpt-6.3-astra", "gpt-6.2-astra"];
  assert.equal(selectVersionFallback("latest", "gpt-6.1-astra", available), "gpt-6.3-astra");
  assert.equal(selectVersionFallback("oldest", "gpt-6.3-astra", available), "gpt-6.1-astra");
  // 请求名自身不参与候选
  assert.equal(selectVersionFallback("latest", "gpt-6.3-astra", available), "gpt-6.2-astra");
});

test("选择：off / 未配置 / 无同族候选时返回 undefined", () => {
  const available = ["gpt-6.1-astra", "gpt-6.3-astra"];
  assert.equal(selectVersionFallback("off", "gpt-6.0-astra", available), undefined);
  assert.equal(selectVersionFallback(undefined, "gpt-6.0-astra", available), undefined);
  assert.equal(selectVersionFallback("latest", "claude-4-sonnet", available), undefined);
});

test("选择：random 按注入的随机源等概率取一个", () => {
  const available = ["gpt-6.1-astra", "gpt-6.3-astra", "gpt-6.2-astra"];
  assert.equal(selectVersionFallback("random", "gpt-6.0-astra", available, () => 0), "gpt-6.1-astra");
  assert.equal(selectVersionFallback("random", "gpt-6.0-astra", available, () => 0.5), "gpt-6.3-astra");
  assert.equal(selectVersionFallback("random", "gpt-6.0-astra", available, () => 0.999), "gpt-6.2-astra");
});

test("模式校验与默认值：非法值回退到 off", () => {
  assert.deepEqual(MODEL_VERSION_FALLBACK_MODES, ["off", "latest", "oldest", "random"]);
  assert.equal(DEFAULT_MODEL_VERSION_FALLBACK_MODE, "off");
  assert.equal(isModelVersionFallbackMode("latest"), true);
  assert.equal(isModelVersionFallbackMode("newest"), false);
  assert.equal(isModelVersionFallbackMode(undefined), false);
  assert.equal(resolveModelVersionFallbackMode({}), "off");
  assert.equal(resolveModelVersionFallbackMode({ model_version_fallback: "oldest" }), "oldest");
  assert.equal(
    resolveModelVersionFallbackMode({ model_version_fallback: "bogus" as never }),
    "off"
  );
});
