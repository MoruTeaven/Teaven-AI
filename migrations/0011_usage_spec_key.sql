-- 为 usage_records 增加 spec_key 列（非 LLM 模型耗时规格桶）。
--
-- 背景：p50/p95 要按「上游 + 模型 + 规格」分桶才有意义——同一模型出 1024x1024 和
-- 2048x2048 耗时差一个数量级。但全参数拼键会让每桶样本量掉到个位数，p95 失去意义，
-- 所以只收**尺寸 / 分辨率**（视频另加时长档）这一个量级参数，由
-- src/admin/latency-spec.ts 归一成稳定的桶键。
--
-- 张数 n 刻意不进桶：n 张 = n 个独立请求，各自排队并发处理，耗时按单张统计。
-- 失败样本不进统计，按 status_code 过滤。
--
-- 空串 = 该记录不参与规格分桶（LLM / 音频 / 未知类型）。
ALTER TABLE usage_records ADD COLUMN spec_key TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_usage_spec_key ON usage_records(spec_key);
