-- API Key 级默认转存设置（最低优先级兜底）。
--
-- 1 = 转存（默认）：图片、视频等上游结果链接会下载并转存到平台存储，再返回平台链接。
-- 0 = 不转存：直接返回上游链接，省去转存耗时。
-- 请求里显式传入的 store_output 等更高优先级参数仍然优先。
ALTER TABLE api_keys ADD COLUMN store_output INTEGER NOT NULL DEFAULT 1;
