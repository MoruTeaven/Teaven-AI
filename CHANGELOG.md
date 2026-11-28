# 更新记录

本项目每个版本更新都有记录。格式遵循 [SemVer](https://semver.org/lang/zh-CN/)，预发布版用 `-dev` 标识。

## 0.1.1-dev.1 — 2026-11-08

- 新增 异常邮件告警：对接 Teaven Email，在 HTTP 5xx 异常、队列处理异常、异步任务失败或过期时自动发送邮件提醒。配置 `ALERT_EMAIL_TO`、`TEAVEN_EMAIL_API_KEY` 即可启用，未配置时静默跳过。同类异常 7 分钟内只提醒一次。
- 修复 管理后台/用户中心在反向代理终止 TLS 的环境下保存操作误报「Cross-origin requests are not allowed」的问题。
- 修复 管理后台偶发加载失败或报「socket is closed」错误的问题。
- 修复 管理后台创建/编辑用户失败的问题。
- 修复 异步任务终态回调未携带密钥头的问题。
