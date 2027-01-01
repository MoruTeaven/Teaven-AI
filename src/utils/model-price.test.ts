/**
 * 多重计费方式（时间段价格、阶梯价格）解析回归测试。
 *
 * 运行方式：
 *   npx esbuild src/utils/model-price.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/model-price.test.mjs
 *   node --test <tmp>/model-price.test.mjs
 *
 * 覆盖：时间段规则的校验与匹配（每天 / 星期 / 跨午夜 / 24:00 / 时区 / 重叠顺序）、
 * 阶梯档位的校验与落档、生效价格的优先级（时间段 > 阶梯 > 基础价）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PRICE_TIMEZONE,
  normalizePriceTiers,
  normalizePriceTimeRules,
  normalizePriceTimezone,
  resolveEffectivePrices,
  resolveModelPrices,
  resolveTierIndex,
  resolveTimeRuleIndex
} from "./model-price.ts";

const OWNER = "模型";

test("时间段规则：规范化、跨午夜、星期与 24:00", () => {
  const rules = normalizePriceTimeRules(OWNER, [
    { name: " 夜间优惠 ", days: [7, 1, 1], start: "22:00", end: "06:00", output_price: "0.25" },
    { start: "09:00", end: "24:00", input_price: "0.8" }
  ]);
  assert.deepEqual(rules, [
    { name: "夜间优惠", days: [1, 7], start: "22:00", end: "06:00", output_price: "0.25" },
    { start: "09:00", end: "24:00", input_price: "0.8" }
  ]);
  assert.equal(normalizePriceTimeRules(OWNER, []), undefined);
  assert.equal(normalizePriceTimeRules(OWNER, undefined), undefined);
});

test("时间段规则：拒绝非法配置", () => {
  const bad: Array<[unknown, RegExp]> = [
    [[{ start: "22:00", end: "22:00", output_price: "1" }], /start 与 end 不能相同/],
    [[{ start: "25:00", end: "06:00", output_price: "1" }], /start 必须是 HH:MM/],
    [[{ start: "22:00", end: "6:00", output_price: "1" }], /end 必须是 HH:MM/],
    [[{ start: "22:00", end: "06:00" }], /至少需要配置/],
    [[{ start: "22:00", end: "06:00", output_price: "abc" }], /output_price 必须是非负数字/],
    [[{ start: "22:00", end: "06:00", days: [], output_price: "1" }], /days 必须是非空数组/],
    [[{ start: "22:00", end: "06:00", days: [0], output_price: "1" }], /days 只能包含 1~7 的整数/],
    [[{ start: "22:00", end: "06:00", days: [8], output_price: "1" }], /days 只能包含 1~7 的整数/],
    [[{ start: "22:00", end: "06:00", days: ["1"], output_price: "1" }], /days 只能包含 1~7 的整数/],
    ["not-array", /必须是数组/]
  ];
  for (const [value, pattern] of bad) {
    assert.throws(() => normalizePriceTimeRules(OWNER, value), pattern);
  }
});

test("时间段匹配：本地时间、跨午夜按开始日判断星期", () => {
  const rules = normalizePriceTimeRules(OWNER, [
    { name: "工作日夜间", days: [5], start: "22:00", end: "06:00", output_price: "0.2" }
  ]);
  assert.ok(rules);
  // 2027-01-01 是周五（Asia/Shanghai）
  const index = (iso: string, timeZone?: string) => resolveTimeRuleIndex(rules, new Date(iso), timeZone);
  assert.equal(index("2027-01-01T14:00:00Z"), 0, "周五 22:00 命中晚间段");
  assert.equal(index("2027-01-01T15:59:00Z"), 0, "周五 23:59 命中");
  assert.equal(index("2027-01-01T16:00:00Z"), 0, "周六 00:00 属于周五开始的跨午夜段");
  assert.equal(index("2027-01-01T21:59:00Z"), 0, "周六 05:59 仍命中");
  assert.equal(index("2027-01-01T22:00:00Z"), -1, "周六 06:00 结束（不含）");
  assert.equal(index("2027-01-01T13:59:00Z"), -1, "周五 21:59 尚未开始");
  // 同一时刻在不同时区星期与时刻不同
  assert.equal(index("2027-01-01T14:00:00Z", "UTC"), -1, "UTC 周五 14:00 未命中");
  assert.equal(index("2027-01-01T15:00:00Z", "UTC"), -1);
});

test("时间段匹配：每天规则、09:00–24:00 与重叠取第一条", () => {
  const rules = normalizePriceTimeRules(OWNER, [
    { name: "白天", start: "09:00", end: "24:00", output_price: "0.8" },
    { name: "全天兜底", start: "00:00", end: "24:00", output_price: "0.5" }
  ]);
  assert.ok(rules);
  assert.equal(resolveTimeRuleIndex(rules, new Date("2027-01-01T01:00:00Z")), 0, "09:00 命中白天");
  assert.equal(resolveTimeRuleIndex(rules, new Date("2027-01-01T15:59:00Z")), 0, "23:59 命中白天");
  assert.equal(resolveTimeRuleIndex(rules, new Date("2027-01-01T16:00:00Z")), 1, "次日 00:00 命中兜底");
  assert.equal(resolveTimeRuleIndex(rules, new Date("2027-01-01T00:59:00Z")), 1, "08:59 命中兜底");
  assert.equal(resolveTimeRuleIndex([], new Date()), -1);
  assert.equal(resolveTimeRuleIndex(rules, new Date("invalid")), -1);
  assert.notEqual(resolveTimeRuleIndex(rules, new Date(), "Not/AZone"), -1, "非法时区回退默认时区");
  assert.equal(DEFAULT_PRICE_TIMEZONE, "Asia/Shanghai");
});

test("阶梯档位：校验与落档（含边界与不封顶）", () => {
  const tiers = normalizePriceTiers(OWNER, [
    { up_to: "1000", output_price: "0.5" },
    { up_to: "10000", output_price: "0.3" },
    { output_price: "0.1" }
  ]);
  assert.deepEqual(tiers, [
    { up_to: "1000", output_price: "0.5" },
    { up_to: "10000", output_price: "0.3" },
    { output_price: "0.1" }
  ]);
  assert.equal(resolveTierIndex(tiers, 0), 0);
  assert.equal(resolveTierIndex(tiers, 1000), 0, "up_to 为含上限");
  assert.equal(resolveTierIndex(tiers, 1000.01), 1);
  assert.equal(resolveTierIndex(tiers, 10000), 1);
  assert.equal(resolveTierIndex(tiers, 10001), 2);
  assert.equal(resolveTierIndex(tiers, -1), -1);
  assert.equal(resolveTierIndex(tiers, Number.NaN), -1);
  assert.equal(resolveTierIndex([], 10), -1);

  // 最后一档有上限：超出后不落档
  const bounded = normalizePriceTiers(OWNER, [{ up_to: 100, output_price: "1" }]);
  assert.equal(resolveTierIndex(bounded, 100), 0);
  assert.equal(resolveTierIndex(bounded, 101), -1);

  const bad: Array<[unknown, RegExp]> = [
    [[{ output_price: "1" }, { output_price: "0.5" }], /up_to 不能为空（仅最后一档可不封顶）/],
    [[{ up_to: "100", output_price: "1" }, { up_to: "100", output_price: "0.5" }], /必须大于上一档上限/],
    [[{ up_to: "100", output_price: "1" }, { up_to: "50", output_price: "0.5" }], /必须大于上一档上限/],
    [[{ up_to: "0", output_price: "1" }], /up_to 必须大于 0/],
    [[{ up_to: "abc", output_price: "1" }], /up_to 必须是非负数字/],
    [[{ up_to: "100" }], /至少需要配置/],
    [[{ up_to: "100", output_price: "-1" }], /output_price 必须是非负数字/],
    ["nope", /必须是数组/]
  ];
  for (const [value, pattern] of bad) {
    assert.throws(() => normalizePriceTiers(OWNER, value), pattern);
  }
});

test("生效价格：时间段 > 阶梯 > 基础价，未给出的字段逐级回退", () => {
  const config = {
    input_price: "2",
    output_price: "8",
    cache_price: "0.5",
    price_unit: "per_1m_tokens" as const,
    price_timezone: "Asia/Shanghai",
    price_tiers: [
      { up_to: "1000", output_price: "6" },
      { output_price: "4", input_price: "1" }
    ],
    price_time_rules: [
      { name: "夜间优惠", start: "22:00", end: "06:00", output_price: "1" }
    ]
  };

  // 2027-01-01T14:30:00Z = 北京时间 22:30，命中夜间优惠
  const night = resolveEffectivePrices(config, { at: new Date("2027-01-01T14:30:00Z"), usage: 500 });
  assert.equal(night.output_price, "1", "时间段规则覆盖阶梯与基础输出价");
  assert.equal(night.input_price, "2", "时间段未给出的输入价回退基础价（阶梯一未设）");
  assert.equal(night.cache_price, "0.5");
  assert.equal(night.matched_time_rule_index, 0);
  assert.equal(night.matched_tier_index, 0);

  // 北京时间 12:00，未命中时间段；用量 500 落第一档
  const dayTier0 = resolveEffectivePrices(config, { at: new Date("2027-01-01T04:00:00Z"), usage: 500 });
  assert.equal(dayTier0.output_price, "6");
  assert.equal(dayTier0.input_price, "2");
  assert.equal(dayTier0.matched_time_rule_index, null);
  assert.equal(dayTier0.matched_tier_index, 0);

  // 用量 5000 落第二档，输入价由阶梯给出
  const dayTier1 = resolveEffectivePrices(config, { at: new Date("2027-01-01T04:00:00Z"), usage: 5000 });
  assert.equal(dayTier1.output_price, "4");
  assert.equal(dayTier1.input_price, "1");
  assert.equal(dayTier1.cache_price, "0.5");
  assert.equal(dayTier1.matched_tier_index, 1);

  // 未提供上下文：用量按 0 落第一档，时间取当前时刻（仅校验不抛错）
  const fallback = resolveEffectivePrices(config);
  assert.equal(fallback.matched_tier_index, 0);

  // 只配置时间段规则、没有基础价时也能给出价格
  const timeOnly = resolveEffectivePrices(
    { price_time_rules: [{ start: "00:00", end: "24:00", output_price: "0.25" }] },
    { at: new Date("2027-01-01T04:00:00Z") }
  );
  assert.equal(timeOnly.output_price, "0.25");
  assert.equal(timeOnly.input_price, null);
});

test("时区与解析：时区校验、未配置返回 null", () => {
  assert.equal(normalizePriceTimezone(OWNER, " Asia/Shanghai "), "Asia/Shanghai");
  assert.equal(normalizePriceTimezone(OWNER, ""), undefined);
  assert.throws(() => normalizePriceTimezone(OWNER, "Mars/Olympus"), /price_timezone 无效/);
  assert.throws(() => normalizePriceTimezone(OWNER, 123), /price_timezone 必须是字符串/);

  const empty = resolveModelPrices(undefined);
  assert.deepEqual(empty, {
    input_price: null,
    output_price: null,
    cache_price: null,
    price_unit: null,
    price_timezone: null,
    price_time_rules: null,
    price_tiers: null
  });
  const resolved = resolveModelPrices({
    input_price: "1",
    price_unit: "per_second",
    price_timezone: "UTC",
    price_time_rules: [{ start: "00:00", end: "12:00", output_price: "0.5" }],
    price_tiers: [{ up_to: "60", output_price: "1" }]
  });
  assert.equal(resolved.price_timezone, "UTC");
  assert.equal(resolved.price_time_rules?.length, 1);
  assert.equal(resolved.price_tiers?.[0]?.up_to, "60");
  // 非法内容按未配置处理，不让目录接口抛错
  const lenient = resolveModelPrices({ price_tiers: [{ up_to: "x", output_price: "1" }] as never });
  assert.equal(lenient.price_tiers, null);
});
