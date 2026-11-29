-- 用户自主启用的模型白名单（JSON 数组字符串）；NULL 表示全部启用
ALTER TABLE users ADD COLUMN enabled_models TEXT;
