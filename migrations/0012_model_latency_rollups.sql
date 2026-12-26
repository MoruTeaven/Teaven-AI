-- 耗时分位数的定时 rollup 表。
--
-- 背景：timing 的 p50/p95 原先是请求时实时扫描 usage_records（每次上限 2000 行）。
-- 样本量上来后这条路径会变成慢查询，因此改为定时把近 17 天的样本聚合进本表，
-- 读取优先用表、表里无新鲜数据时再实时兜底。
--
-- bucket_key 形如 `l1|<upstream_id>|<model>|<endpoint>|` 或
-- `l2|<upstream_id>|<model>|<endpoint>|<spec_key>`：
--   l1 = 上游 + 模型 + 端点（兜底层）
--   l2 = l1 + 规格桶（尺寸/分辨率，视频加时长档；张数 n 不入桶）
-- computed_at 为 ISO 串，读取端据此判断是否足够新鲜。
CREATE TABLE IF NOT EXISTS model_latency_rollups (
  bucket_key   TEXT PRIMARY KEY,
  p50_ms       INTEGER NOT NULL,
  p95_ms       INTEGER NOT NULL,
  sample_count INTEGER NOT NULL,
  computed_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_latency_rollups_computed ON model_latency_rollups(computed_at);
