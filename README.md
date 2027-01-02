# Teaven AI Gateway

Teaven AI Gateway 是一个多租户 AI 基础设施项目。它面向平台用户提供统一的 OpenAI 兼容调用入口，并通过插件化 Provider 架构适配各种上游模型服务商。

项目定位类似 NewAPI，但目标范围更聚焦：

- 文本 LLM：兼容 OpenAI API，支持流式响应。
- 图片、视频及其他文件类能力：统一为异步任务，不走同步流式接口。
- 多用户、多 API Key、多上游插件、多上游模型路由。
- 现行生产形态为**自建 Node 22 + esbuild**（Nomad exec，端口 3010）。⚠️ 这是过渡态——**目标运行时已定为 celld / workerd**，本项目是 9 个服务里第一个迁移目标。部署细节见 [部署手册](docs/deployment.md)。

## 核心目标

- 对用户暴露统一接口，降低不同上游的接入成本。
- 对平台内部统一鉴权、限流、配额、计费、日志和审计。
- 对上游供应商做模型别名、协议转换、错误归一、重试和故障切换。
- 上游以插件形式扩展，核心平台不绑定固定供应商清单。
- 文本接口直接适配 OpenAI `chat/completions` 的请求、响应和 SSE 流式协议。
- 媒体类任务全部通过异步任务模型承载，避免长耗时同步请求占用边缘连接。

## 能力范围

### 统一接口原则

对外接口由平台定义，不直接暴露上游供应商的真实协议形态。上游可以是同步、异步、轮询、回调或非标准接口，但用户始终按 Teaven AI Gateway 的统一接口调用。

| 上游形态 | 示例 | 平台处理方式 |
| --- | --- | --- |
| 文本流式 | OpenAI 兼容文本模型 | 对外保持 `/v1/chat/completions` 和 OpenAI SSE 流式协议。 |
| 媒体仅异步 | 模力方舟生图 | 对外创建平台任务，内部保存上游任务 ID，后台轮询或接收回调后更新结果。 |
| 媒体仅同步 | 硅基流动生图 | 对外仍创建平台任务，后台 Worker 调用同步上游，拿到结果后写入 R2 并完成任务。 |
| 非统一规范 | 讯飞星辰等 | 通过 Provider Adapter 转换鉴权、请求、响应、错误码和任务状态。 |

因此，图片、视频和文件类能力即使上游支持同步返回，平台对外也统一为异步任务接口，避免用户感知上游差异。

### 文本 LLM

- `POST /v1/chat/completions`
- 支持 `stream: true` 的 OpenAI 兼容 SSE 输出。
- 支持非流式文本响应。
- 支持模型别名，例如将 `gpt-4o-mini`、`deepseek-chat`、`qwen-plus` 映射到不同上游。
- 支持按租户、API Key、模型、上游进行限流和配额控制。

### 异步媒体任务

- 图片生成、视频生成、文件处理等能力统一为异步任务。
- 用户提交任务后获得 `task_id`。
- 用户通过查询接口或 webhook 获取最终结果。
- 文件仅在需要平台托管时存储到 Cloudflare R2，默认最多保存 24 小时，到期删除。
- 任务支持 `store_output` 控制是否转存结果文件：请求未显式指定时按 API Key 的转存设置（默认转存）执行；关闭后直接返回上游链接，省去等待 R2 下载和上传的时间。请求显式传入 `store_output` 时以请求为准。
- 转存设置属于 API Key（`store_output`，默认开启），可在用户中心新建或编辑密钥时切换；启用该字段需先执行 `migrations/0013_api_key_store_output.sql` 与 `migrations_pg/schema.sql` 的追加段。
- 如果上游只返回 base64 或二进制内容，平台会强制转存到 R2，并按文件存储时长删除。

### OpenAI 兼容端点

除 Chat Completions 外，网关按 OpenAI 公开 API 契约补齐同步透传端点，调用方可直接换 base_url 用官方 SDK：

- `POST /v1/embeddings`：文本向量化。
- `POST /v1/audio/transcriptions`、`POST /v1/audio/translations`：语音转写与翻译（multipart）。
- `POST /v1/audio/speech`：语音合成，返回音频二进制。
- `POST /v1/images/edits`、`POST /v1/images/variations`：图生图与图像变体（multipart）。
- `POST /v1/translate`：文本翻译，请求/响应字段兼容 DeepL API v2。
- `POST /v1/decisions`：决策模型，兼容 OpenAI Decisions API（`input` + `questions[]` → `answers[]`）。
- `POST /v1/systemone`：决策模型，兼容 TypeSafe System One / Jev（`state` + `questions{}` → `answers{}`）。
- `POST /v1/ocr`：OCR，兼容 Mistral OCR API `POST /v1/ocr`。
- `POST /v1/music`：音乐生成，兼容 ElevenLabs Music API `POST /v1/music`，返回音频二进制。
- `POST /v1/videos`、`GET /v1/videos/{id}`、`GET /v1/videos/{id}/content`、`DELETE /v1/videos/{id}`：视频生成，兼容 OpenAI Videos / Azure OpenAI v1 视频契约（底层走统一异步任务）。
- Files API：`POST /v1/files` 上传、`GET /v1/files` 列表、`GET /v1/files/{file_id}` 元数据、`GET /v1/files/{file_id}/content` 下载、`DELETE /v1/files/{file_id}` 删除。

所有 OpenAI 兼容响应额外携带 `actual_model` 字段（真实执行的裸模型名，格式 `上游标识符/模型名`）。响应 `model` 与实际命中的实体一致：直接调用模型组或聚合组命中模型组时返回模型组别名；直接调用裸模型或聚合组命中裸模型时返回具体模型名（`上游标识符/模型名`）；聚合组自身别名永不返回。

非 LLM 模型（图片、视频等耗时能力）的同步与异步响应额外携带 `timing` 字段组，用于前端展示「预计时长」：

```json
"timing": {
  "estimated_ms": 4200,
  "p50_ms": 4200,
  "p95_ms": 11500,
  "sample_count": 128,
  "scope": "upstream_model_spec",
  "source": "rollup_17d",
  "updated_at": "2026-12-26T12:00:00.000Z"
}
```

- `estimated_ms` 即 p50，可直接作为「预计时长」展示；`p95_ms` 用于展示「最慢情况」。
- `scope`：`upstream_model_spec` 表示命中「上游 + 模型 + 规格」桶；`upstream_model` 表示规格桶样本不足，回退到「上游 + 模型」这一级。样本仍不足时不下发 `timing` 字段。
- `source`：`rollup_17d` 表示来自定时聚合表 `model_latency_rollups`（默认路径）；`live_17d` 表示聚合表暂无新鲜数据、本次实时扫描兜底。两者都是近 17 天窗口。
- 规格桶只按**尺寸 / 分辨率**（视频另加时长档）分桶，形如 `p1024x1024`、`a16:9@hd`、`p1280x720|d5`。张数 `n` 不参与分桶：`n` 张是 `n` 个独立请求，各自排队并发处理。
- 只统计成功样本（2xx 且排除异步建单的 202 排队延迟）；异步任务按「建单 → 终态」的真实总时长统计。
- 这是**下单前的估计值**，任务完成后不会被实测值覆盖。
- 聚合表由后台定时重算（最短 5 分钟一次，Node 形态走常驻定时器、celld 形态走 `scheduled`）；表数据超过 15 分钟视为过期，自动回退实时扫描。因此新增此能力需要先执行 `migrations/0012_model_latency_rollups.sql` 与 `migrations_pg/schema.sql` 的追加段。

公开模型目录（`/v1/models` 与用户中心的可用模型）可通过管理后台「站点设置 → 模型列表展示」选择展示 **裸模型**、**模型组**（可多选，默认只展示模型组）；聚合组不在其中展示。裸模型的真实名（也是直连调用名）为 `上游标识符/上游模型名`（如 `openai/gpt-4o-mini`），可被直接调用；模型别名默认使用上游模型名本身，不占用 `上游标识符/模型名` 格式，避免与模型组别名冲突；聚合组是透明路由入口，可聚合模型组或裸模型，不返回聚合组自身别名。`GET /v1/aggregation-groups` 返回当前 API Key 可访问的全部聚合组；`GET /v1/models?aggregation=<聚合组别名>` 可仅展示该聚合组的直接成员模型（裸模型或模型组），不受「模型列表展示」勾选种类影响，仍受 API Key 白名单、用户启用与 `modality` 过滤；未知或非聚合组别名返回空列表。两个接口搭配使用：先取聚合组列表，再用返回的 `id` 查询该聚合组的成员模型。

### 上游适配

上游不是固定清单，而是通过 Provider Plugin 自由扩充。一个 Provider Plugin 至少包含：

- 插件清单：插件 ID、名称、版本、能力、配置 schema。
- Adapter 实现：鉴权、请求转换、响应转换、流式解析、错误映射、用量提取。
- 执行模式声明：同步、异步轮询、异步回调、流式、非流式。
- 凭证配置：上游 Key、签名密钥、endpoint、区域等。
- 默认模型映射：可选，用于快速把上游模型注册为平台模型别名。

官方或内置插件可以先提供 OpenAI 兼容、Cloudflare Workers AI、模力方舟、魔搭社区（ModelScope）等实现；其他供应商，例如讯飞星辰或私有模型服务，也应通过同一插件接口接入。

新增上游不应改变对外 API、任务状态、计费格式和错误格式。接入顺序应是先新增或启用对应 Provider Plugin，再配置上游实例，最后在上游实例下添加模型别名和上游真实模型名。

Provider Adapter 还需要声明上游能力和执行模式，例如文本是否支持流式、图片生成是同步还是异步、异步结果需要轮询还是 webhook。平台根据这些声明选择执行流程，但不改变对外 API 形态。

## 部署形态

现行生产为自建 Node 22 + esbuild，完整流程见 [部署手册](docs/deployment.md)：

- Node 22 + esbuild：HTTP 服务，产物为 `dist/server.js`。
- PostgreSQL：租户、用户、Key、上游模型路由、任务、账单汇总等关系型数据（schema 见 `migrations_pg/schema.sql`）。
- Cloudflare R2：上传文件与需要转存的异步任务输出，经 S3 兼容协议直连，业务文件默认最多保存 24 小时。
- Nomad `exec`：进程管理与健康检查，静态端口 3010。
- nginx + EdgeOne：域名入口与 SSE 流式透传。

**目标运行时：celld / workerd**（2026-10-12 定版，不走 Node LTS）。注意 celld 路线**保留 PostgreSQL + Patroni 与 HAProxy :6432**，celld 官方 compat 表 Hyperdrive = No，反而更需要连接池。

`src/adapters/` 下的 `d1-pg.ts`、`kv-pg.ts`、`r2-s3.ts`、`task-queue.ts` 是**数据库与对象存储适配层**，迁 celld 后依然保留——celld 替代的是「平台适配层」，不是「数据库适配层」。

Worker 形态配置为 `wrangler.json`（celld 只接受 json/jsonc，不接受 toml）。

## 文档

- [技术设计](docs/technical-design.md)
- [部署手册](docs/deployment.md)
- [Provider 插件开发指南](docs/provider-plugin-guide.md)
- [配置说明](docs/configuration.md)
- [模态 API 设计](docs/modality-api-design.md)

## 本地开发

要求 Node.js 22+；Wrangler 4 需要该版本或更高版本。

安装依赖：

```bash
npm install
```

类型检查与构建（生产形态的产物）：

```bash
npm run release      # 等价于 npm run typecheck && npm run build
```

### 走自建形态（与生产一致）

需要本地 PostgreSQL，`.env` 中配 `DATABASE_URL` 与 `S3_*`：

```bash
npm run dev:node     # 等价于 npm run build && npm start
```

### 走 Worker 形态（调试用）

复制本地环境变量示例并填入真实密钥：

```bash
cp .dev.vars.example .dev.vars
npm run dev          # wrangler dev，默认端口 8787
```

配置读 `wrangler.json`。

当前 MVP 已实现：

- `GET /health`
- `GET /admin`
- `GET /account`
- `GET /v1/models`
- `GET /v1/aggregation-groups`
- `POST /v1/chat/completions`
- `POST /v1/embeddings`
- `POST /v1/images/generations`
- `POST /v1/images/edits`
- `POST /v1/images/variations`
- `POST /v1/async/images/generations`
- `POST /v1/audio/transcriptions`
- `POST /v1/audio/translations`
- `POST /v1/audio/speech`
- `POST /v1/tasks`
- `GET /v1/tasks`
- `GET /v1/tasks/{task_id}`
- `POST /v1/tasks/{task_id}/cancel`
- `POST /v1/files`
- `GET /v1/files`
- `GET /v1/files/{file_id}`
- `GET /v1/files/{file_id}/content`
- `DELETE /v1/files/{file_id}`
- `GET /v1/files/{key}`（任务输出下载）

默认鉴权使用 `.dev.vars` 中的 `DEV_API_KEY`。请求示例：

```http
Authorization: Bearer dev-only-change-me
```

### 管理员后台

本地启动后访问：

```text
http://localhost:8787/admin
```

管理员后台使用独立的 `ADMIN_TOKEN` 作为管理员密码。访问 `/admin` 会先跳转到登录页；登录成功后服务端写入 HttpOnly 会话 Cookie，并自动进入管理后台。

当前后台支持：

- 侧栏导航、深色/浅色主题切换和响应式布局。
- 网关配置来源、鉴权模式和 Cloudflare 绑定状态概览。
- 功能状态矩阵、接口清单、告警和部署缺口提示。
- 模型管理：创建、更新、删除、重置模型配置，并立即作为网关实际路由配置生效。
- 模型分组分两种：**模型组**（如 `tier:advanced`，多个裸模型的公开别名，调用时按权重随机挑选成员，失败自动回退；`model` 返回组别名，`actual_model` 返回实际命中的 `上游标识符/模型名`）与**聚合组**（透明路由，可聚合模型组或裸模型；不返回聚合组自身别名——命中模型组时 `model` 返回该模型组别名，命中裸模型时返回具体模型名，`actual_model` 始终是真实裸模型名）。裸模型也可直接调用，调用名为 `上游标识符/模型名`（如 `openai/gpt-4o-mini`），此时 `model` 返回该名称；模型别名默认就是上游模型名本身，不再自动命名为 `上游标识符/模型名`，避免与模型组别名冲突。公开模型目录默认只列出模型组，可在「站点设置 → 模型列表展示」中多选展示裸模型、模型组、聚合组。支持一键初始化默认三组骨架。
- 模型与模型组、聚合组均可在管理后台配置三档价格——**输入价格**（`input_price`）、**输出价格**（`output_price`）、**缓存价格**（`cache_price`），三档共用计费单位 `price_unit`（元 / 1M Token、元 / 次 或 元 / 秒；视频、音频等按时长计费的模型可按秒计价），在模型详情、分组卡片与 `/v1/models` 中展示；未配置的档位为空。另支持两种多重计费方式（同样仅作价格标记）：**时间段价格** `price_time_rules`（按每天或指定星期、时段设置单价，支持跨午夜，时区由 `price_timezone` 指定，默认 `Asia/Shanghai`）与**阶梯价格** `price_tiers`（按计费周期内累计用量分档设置单价）。
- 用户管理：创建用户、启用/禁用用户、查看/启用/禁用 API Key、配置 Key 可访问模型。API Key 创建应由用户中心提供。
- 模型用量：记录聊天补全和任务创建用量，按模型聚合请求数、token 和媒体单位。
- 上游配置、上游模型、运行时路由、Provider 插件和上游凭证状态查看。
- Provider 静态健康检查。
- 异步任务列表、状态过滤、关键词搜索、任务详情和管理员取消任务。
- 当前 `GatewayConfig` 导出、API 调用示例和 `MODEL_CONFIG_JSON` 格式校验。

后台保存的模型、用户、API Key 和用量记录优先写入 `AI_GATEWAY_KV`；未绑定 KV 时会退回内存存储，仅适合本地开发。API Key 明文只应在用户中心创建时展示一次，后台只保存哈希和前缀。

示例本地环境变量：

```bash
ADMIN_TOKEN=admin-dev-only-change-me
```

### 用户中心

本地启动后访问：

```text
http://localhost:8787/account
```

用户中心使用 `USER_CENTER_TOKEN` 作为当前 MVP 的访问口令。首次使用邮箱和访问口令登录时会自动创建用户；登录后支持：

- 查看个人资料、租户 ID、可用模型和存储状态。
- 在「我的模型」里按标签启用或弃用模型；`/v1/models` 与 API 调用只对外暴露管理员启用且该用户已启用的模型。
- 自助创建 API Key，密钥明文只展示一次。
- 禁用自己的 API Key，配置 Key 可访问模型和过期时间。
- 查看当前用户的用量汇总和最近异步任务。
- 取消当前租户下仍处于 queued/running 状态的任务。

#### 用户中心接口文档

基础约定：

| 项目 | 说明 |
| --- | --- |
| Base URL | 本地 `wrangler dev` 为 `http://localhost:8787`，本地自建形态为 `http://localhost:3010`，线上为 `https://model.chenyande.com` |
| 页面入口 | `GET /account`，未登录会跳转到 `/account/login` |
| 鉴权方式 | 用户中心 JSON API 使用 `teaven_account_session` Cookie 会话鉴权，不使用 `Authorization: Bearer` |
| 会话有效期 | 7 天，Cookie 属性为 `HttpOnly; SameSite=Lax; Path=/account`，HTTPS 下自动增加 `Secure` |
| 登录口令 | 推荐配置 `USER_CENTER_TOKEN`；代码未配置时会退回使用 `ADMIN_TOKEN` 作为访问口令 |
| JSON 请求头 | 带 JSON 请求体的接口必须使用 `Content-Type: application/json` |
| 响应头 | JSON API 会返回 `Content-Type: application/json; charset=utf-8` 和 `X-Request-Id` |
| 存储 | 绑定 `AI_GATEWAY_KV` 时为持久化存储；自建形态由 `src/adapters/kv-pg.ts` 映射到 PostgreSQL。未绑定时退回内存，仅适合本地开发 |

网页登录接口：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/account/login` | 返回用户中心登录页；已登录时跳转到 `/account` |
| `POST` | `/account/login` | 提交表单登录，字段为 `email` 和 `access_token`；首次登录会自动创建用户 |
| `POST` | `/account/logout` | 清除用户中心 Cookie，并跳转到 `/account/login` |
| `GET` | `/account` | 返回用户中心页面；未登录时跳转到 `/account/login` |

错误响应统一格式：

```json
{
  "error": {
    "message": "name is required",
    "type": "invalid_request_error",
    "param": "name",
    "code": "invalid_request"
  }
}
```

常见状态码：

| 状态码 | 场景 |
| --- | --- |
| `200` | 请求成功 |
| `201` | API Key 创建成功 |
| `202` | 异步测试任务已创建 |
| `400` | 请求体、字段类型或参数不合法 |
| `401` | 用户中心未配置访问口令、会话无效或会话过期 |
| `404` | 接口、API Key 或任务不存在，或资源不属于当前用户 |
| `409` | 任务当前状态不可取消 |
| `500` | 服务端内部错误 |

通用对象字段：

| 对象 | 字段 | 说明 |
| --- | --- | --- |
| `user` | `id` | 用户 ID |
| `user` | `organization_id` | 租户 ID，用户中心按租户隔离用量、任务和 API Key |
| `user` | `email` | 登录邮箱 |
| `user` | `name` | 用户显示名，未设置时为 `null` |
| `user` | `role` | 用户角色，当前用户中心自动创建用户为 `member` |
| `user` | `status` | 用户状态，`active` 或 `disabled` |
| `user` | `created_at` / `updated_at` | ISO 8601 时间字符串 |
| `api_key` | `id` | API Key ID，用于更新、禁用和查看明文 |
| `api_key` | `organization_id` / `user_id` | API Key 所属租户和用户 |
| `api_key` | `name` | API Key 名称 |
| `api_key` | `key_prefix` | API Key 前缀，仅用于识别，不是完整密钥 |
| `api_key` | `allowed_models` | 可访问模型列表；空数组表示不限制模型 |
| `api_key` | `status` | `active`、`disabled` 或历史数据中的 `expired` |
| `api_key` | `expires_at` | 过期时间，未设置时为 `null` |
| `api_key` | `last_used_at` | 最近使用时间，尚未使用时为 `null` |
| `usage` | `total_requests` | 当前用户 API Key 产生的总请求数 |
| `usage` | `total_tokens` / `prompt_tokens` / `completion_tokens` | Token 用量汇总 |
| `usage` | `media_count` | 图片、视频、文件等媒体单位数量 |
| `usage` | `cost` | 成本字段，当前按记录聚合 |
| `usage` | `by_model` | 按模型聚合的用量列表，按请求数降序 |
| `usage` | `recent` | 最近 50 条用量明细，按创建时间倒序 |
| `task` | `id` | 异步任务 ID |
| `task` | `type` | 任务类型，例如 `image.generation`、`video.generation`、`file.processing` |
| `task` | `model` | 任务使用的模型别名 |
| `task` | `status` | `queued`、`running`、`succeeded`、`failed`、`canceled` 或 `expired` |
| `task` | `cancelable` | 是否可取消，仅 `queued` 和 `running` 为 `true` |
| `task` | `diagnostics` | 上游、Provider、轮询次数和最近错误等诊断信息 |
| `task` | `last_event` | 最近一条任务事件 |
| `task` | `error` | 任务错误信息，无错误时为 `null` |
| `model` | `id` | 模型别名，调用网关时作为 `model` 传入 |
| `model` | `modality` | 模型能力分类：`llm`、`embedding`（嵌入/向量）、`translation`、`ocr`、`image_generation`、`video_generation`、`music_generation`、`asr`、`tts` 或 `file`；旧版 `text`/`image`/`video`/`audio` 会自动归一 |
| `model` | `input_types` | 模型可接受的输入类型数组，可多选：`text`、`image`、`audio`、`video`、`file`；模型组取成员并集 |
| `model` | `output_types` | 模型可产出的输出类型数组，可多选：`text`、`image`、`audio`、`video`、`file`；模型组取成员并集 |
| `model` | `architecture` | 兼容 OpenRouter 等聚合网关的能力结构：`modality`（如 `text+image->text`）、`input_modalities`、`output_modalities`；与 `input_types` / `output_types` 同时返回 |
| `model` | `input_price` | 输入价格（提示词 / 输入 Token），未配置为 `null` |
| `model` | `output_price` | 输出价格（生成内容 / 输出 Token），未配置为 `null` |
| `model` | `cache_price` | 缓存命中价格（缓存输入 Token），未配置为 `null` |
| `model` | `price_unit` | 三档价格共用的计费单位：`per_1m_tokens`（每百万 Token）、`per_call`（每次调用）或 `per_second`（每秒，适用于视频、音频等按时长计费的模型），未配置为 `null` |
| `model` | `price_timezone` | 时间段规则的计费时区（IANA 时区名），未配置为 `null`（按 `Asia/Shanghai` 解释） |
| `model` | `price_time_rules` | 时间段价格规则数组：每项含 `start` / `end`（`HH:MM`，可跨午夜，`end` 可取 `24:00`）、可选 `name` 与 `days`（1~7，1=周一，不填表示每天），以及 `input_price` / `output_price` / `cache_price`；多条重叠时取第一条命中的。未配置为 `null` |
| `model` | `price_tiers` | 阶梯价格档位数组：每项含 `up_to`（含上限，升序，最后一档可不填表示以上不封顶）与 `input_price` / `output_price` / `cache_price`；按用量落档取价。未配置为 `null` |
| `model` | `supports_stream` | 是否支持流式文本调用 |
| `model` | `supports_async` | 是否支持异步任务 |
| `model` | `image_mode` | 图片生成模式标签，仅 `image_generation` 模态有值：`text-to-image`（文生图）、`image-to-image`（图生图）、`both`（都支持） |
| `model` | `supported_image_sizes` | 图片模型支持的尺寸预设列表，包含 `name`（比例名称）、`width`、`height` 和可选的 `quality`（画质标签）。调用时可使用 `aspect_ratio` 和 `quality` 让网关自动匹配。 |
| `model` | `status` | 模型状态，用户中心只返回非 `disabled` 模型 |

获取用户中心首页数据：

```http
GET /account/api/profile
Cookie: teaven_account_session=<session>
```

返回当前用户、API Key、用量、最近任务、可用模型和存储状态。`tasks` 默认最多返回当前租户最近 50 条任务。

```json
{
  "user": {
    "id": "user_xxx",
    "organization_id": "organization_xxx",
    "email": "user@example.com",
    "name": "张三",
    "role": "member",
    "status": "active",
    "created_at": "2026-06-20T08:00:00.000Z",
    "updated_at": "2026-06-20T08:00:00.000Z"
  },
  "api_keys": [
    {
      "id": "key_xxx",
      "organization_id": "organization_xxx",
      "user_id": "user_xxx",
      "name": "生产环境",
      "key_prefix": "tvai_xxxxxxxxx",
      "allowed_models": ["gpt-4o-mini"],
      "status": "active",
      "expires_at": null,
      "created_at": "2026-06-20T08:00:00.000Z",
      "updated_at": "2026-06-20T08:00:00.000Z",
      "last_used_at": null
    }
  ],
  "usage": {
    "total_requests": 0,
    "total_tokens": 0,
    "prompt_tokens": 0,
    "completion_tokens": 0,
    "media_count": 0,
    "cost": 0,
    "by_model": [],
    "recent": []
  },
  "tasks": [],
  "models": [
    {
      "id": "gpt-4o-mini",
      "modality": "llm",
      "supports_stream": true,
      "supports_async": true,
      "status": "active"
    }
  ],
  "storage": {
    "durable": true,
    "source": "AI_GATEWAY_KV"
  }
}
```

更新个人资料：

```http
PATCH /account/api/profile
Content-Type: application/json
Cookie: teaven_account_session=<session>

{
  "name": "张三"
}
```

请求字段：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `name` | `string \| null` | 否 | 用户显示名；不传保持当前值，传空字符串或 `null` 清空显示名 |

响应：

```json
{
  "user": {
    "id": "user_xxx",
    "organization_id": "organization_xxx",
    "email": "user@example.com",
    "name": "张三",
    "role": "member",
    "status": "active",
    "created_at": "2026-06-20T08:00:00.000Z",
    "updated_at": "2026-06-20T08:05:00.000Z"
  }
}
```

获取用量汇总：

```http
GET /account/api/usage
Cookie: teaven_account_session=<session>
```

响应：

```json
{
  "usage": {
    "total_requests": 12,
    "total_tokens": 3456,
    "prompt_tokens": 1200,
    "completion_tokens": 2256,
    "media_count": 0,
    "cost": 0,
    "by_model": [
      {
        "model": "gpt-4o-mini",
        "requests": 12,
        "total_tokens": 3456,
        "prompt_tokens": 1200,
        "completion_tokens": 2256,
        "media_count": 0,
        "cost": 0
      }
    ],
    "recent": [
      {
        "id": "usage_xxx",
        "request_id": "req_xxx",
        "organization_id": "organization_xxx",
        "api_key_id": "key_xxx",
        "endpoint": "/v1/chat/completions",
        "model": "gpt-4o-mini",
        "status_code": 200,
        "latency_ms": 860,
        "stream": false,
        "prompt_tokens": 100,
        "completion_tokens": 188,
        "total_tokens": 288,
        "media_count": 0,
        "cost": 0,
        "created_at": "2026-06-20T08:10:00.000Z"
      }
    ]
  }
}
```

创建 API Key：

```http
POST /account/api/api-keys
Content-Type: application/json
Cookie: teaven_account_session=<session>

{
  "name": "生产环境",
  "allowed_models": ["gpt-4o-mini"],
  "expires_at": "2026-12-31T23:59:59.000Z"
}
```

请求字段：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `name` | `string` | 否 | API Key 名称；不传或传空字符串时使用 `默认密钥` |
| `allowed_models` | `string[] \| null` | 否 | 限制该 Key 可调用的模型；不传、`null`、空字符串或空数组表示不限制 |
| `expires_at` | `string \| null` | 否 | ISO 8601 过期时间；不传、`null` 或空字符串表示永不过期 |

响应状态码为 `201`。`secret` 是完整 API Key 明文，创建时必须立即保存；后续常规列表只返回 `key_prefix`。

```json
{
  "api_key": {
    "id": "key_xxx",
    "organization_id": "organization_xxx",
    "user_id": "user_xxx",
    "name": "生产环境",
    "key_prefix": "tvai_xxxxxxxxx",
    "allowed_models": ["gpt-4o-mini"],
    "status": "active",
    "expires_at": "2026-12-31T23:59:59.000Z",
    "created_at": "2026-06-20T08:00:00.000Z",
    "updated_at": "2026-06-20T08:00:00.000Z",
    "last_used_at": null
  },
  "secret": "tvai_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "warning": "请立即复制保存，密钥明文只会显示一次。"
}
```

更新 API Key：

```http
PATCH /account/api/api-keys/{api_key_id}
Content-Type: application/json
Cookie: teaven_account_session=<session>

{
  "name": "生产环境-只读",
  "status": "active",
  "allowed_models": ["gpt-4o-mini"],
  "expires_at": null
}
```

请求字段：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `name` | `string` | 否 | 新名称，传入时不能为空字符串 |
| `status` | `string` | 否 | 只能为 `active` 或 `disabled` |
| `allowed_models` | `string[] \| null` | 否 | 新模型限制；传 `null`、空字符串或空数组可清空限制 |
| `expires_at` | `string \| null` | 否 | 新过期时间；传 `null` 或空字符串可清除过期时间 |

响应：

```json
{
  "api_key": {
    "id": "key_xxx",
    "organization_id": "organization_xxx",
    "user_id": "user_xxx",
    "name": "生产环境-只读",
    "key_prefix": "tvai_xxxxxxxxx",
    "allowed_models": ["gpt-4o-mini"],
    "status": "active",
    "expires_at": null,
    "created_at": "2026-06-20T08:00:00.000Z",
    "updated_at": "2026-06-20T08:15:00.000Z",
    "last_used_at": null
  }
}
```

禁用 API Key：

```http
DELETE /account/api/api-keys/{api_key_id}
Cookie: teaven_account_session=<session>
```

该接口不会物理删除数据，只会把当前用户自己的 API Key 状态改为 `disabled`。

查看 API Key 明文：

```http
POST /account/api/api-keys/{api_key_id}/reveal
Content-Type: application/json
Cookie: teaven_account_session=<session>

{
  "access_token": "user-center-dev-only-change-me"
}
```

请求字段：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `access_token` | `string` | 是 | 用户中心访问口令，用于二次确认 |

响应：

```json
{
  "api_key_id": "key_xxx",
  "token": "tvai_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
}
```

说明：仅支持查看当前版本创建并保存了加密明文的 Key。旧版本 Key 如果没有 `encrypted_key`，会返回 `404`，需要重新创建。

列出任务：

```http
GET /account/api/tasks?limit=50
Cookie: teaven_account_session=<session>
```

查询参数：

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `limit` | `number` | 否 | 返回数量，默认 `50`，最小 `1`，最大 `100`；非数字时使用默认值 |

响应：

```json
{
  "object": "list",
  "data": [
    {
      "id": "task_xxx",
      "type": "image.generation",
      "model": "image-model",
      "status": "running",
      "upstream_id": "openai",
      "plugin_id": "openai-compatible",
      "provider_task_id": "provider_task_xxx",
      "cancelable": true,
      "store_output": true,
      "diagnostics": {
        "upstream_id": "openai",
        "plugin_id": "openai-compatible",
        "provider_execution_mode": null,
        "provider_task_id": "provider_task_xxx",
        "provider_status": "running",
        "provider_response_code": null,
        "provider_http_status": 200,
        "poll_count": 1,
        "create_attempt_count": 1,
        "last_poll_at": "2026-06-20T08:20:00.000Z",
        "next_poll_at": "2026-06-20T08:20:05.000Z",
        "last_error": null,
        "last_event": null
      },
      "last_event": null,
      "created_at": "2026-06-20T08:19:00.000Z",
      "updated_at": "2026-06-20T08:20:00.000Z",
      "completed_at": null,
      "error": null
    }
  ]
}
```

获取任务详情：

```http
GET /account/api/tasks/{task_id}
Cookie: teaven_account_session=<session>
```

任务必须属于当前用户所在租户。详情响应相比列表多出 `object`、`provider_execution_mode`、`input`、`output`、`storage_ttl_seconds`、`output_expires_at`、`callback_url`、`metadata` 和 `events`。

```json
{
  "task": {
    "id": "task_xxx",
    "object": "task",
    "type": "image.generation",
    "model": "image-model",
    "status": "succeeded",
    "upstream_id": "openai",
    "plugin_id": "openai-compatible",
    "provider_execution_mode": "async",
    "provider_task_id": "provider_task_xxx",
    "input": {
      "prompt": "一只橘猫"
    },
    "output": [
      {
        "type": "image",
        "url": "https://example.com/output.png",
        "stored": true,
        "source": "r2",
        "expires_at": "2026-06-21T08:20:00.000Z"
      }
    ],
    "store_output": true,
    "storage_ttl_seconds": 86400,
    "output_expires_at": "2026-06-21T08:20:00.000Z",
    "callback_url": null,
    "metadata": {
      "source": "account_test",
      "user_id": "user_xxx"
    },
    "error": null,
    "diagnostics": {},
    "events": [],
    "created_at": "2026-06-20T08:19:00.000Z",
    "updated_at": "2026-06-20T08:20:00.000Z",
    "completed_at": "2026-06-20T08:20:00.000Z"
  }
}
```

取消任务：

```http
POST /account/api/tasks/{task_id}/cancel
Cookie: teaven_account_session=<session>
```

只有 `queued` 和 `running` 状态的任务可以取消。已完成、失败、已取消或已过期任务会返回 `409`。

模型测试：

```http
POST /account/api/test
Content-Type: application/json
Cookie: teaven_account_session=<session>
```

文本模型请求示例：

```json
{
  "model": "gpt-4o-mini",
  "mode": "sync",
  "prompt": "用一句话介绍 Teaven AI",
  "temperature": 0.7,
  "max_tokens": 1000
}
```

文本模型请求字段：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `model` | `string` | 是 | 要测试的模型别名 |
| `mode` | `string` | 否 | `sync` 或 `stream`，默认 `sync`；模型不支持流式时不能使用 `stream` |
| `prompt` | `string` | 是 | 用户输入内容 |
| `temperature` | `number` | 否 | 采样温度，默认 `0.7` |
| `max_tokens` | `number` | 否 | 最大输出 token，默认 `1000` |

文本同步响应：

```json
{
  "mode": "sync",
  "model": "gpt-4o-mini",
  "duration_ms": 860,
  "response": {
    "id": "chatcmpl_xxx",
    "object": "chat.completion"
  }
}
```

文本流式响应会被用户中心接口收集后一次性返回：

```json
{
  "mode": "stream",
  "model": "gpt-4o-mini",
  "duration_ms": 1200,
  "content": "data: ...\n\n"
}
```

非文本模型请求示例（使用 `width`/`height`）：

```json
{
  "model": "image-model",
  "prompt": "一只橘猫",
  "input": {
    "width": 1024,
    "height": 1024,
    "image_count": 1,
    "steps": 30,
    "guidance_scale": 1,
    "negative_prompt": "低清晰度、畸形",
    "seed": 123456
  },
  "store_output": true,
  "storage_ttl_seconds": 86400
}
```

非文本模型请求示例（使用 `aspect_ratio`/`quality`）：

```json
{
  "model": "image-model",
  "prompt": "一只橘猫",
  "input": {
    "aspect_ratio": "16:9",
    "quality": "hd",
    "image_count": 1
  },
  "store_output": true,
  "storage_ttl_seconds": 86400
}
```

非文本模型会创建异步任务，响应状态码为 `202`。

```json
{
  "mode": "async_task",
  "model": "image-model",
  "modality": "image_generation",
  "task": {
    "id": "task_xxx",
    "type": "image.generation",
    "model": "image-model",
    "status": "queued",
    "upstream_id": "openai",
    "plugin_id": "openai-compatible",
    "provider_task_id": null,
    "cancelable": true,
    "store_output": true,
    "diagnostics": {},
    "last_event": null,
    "created_at": "2026-06-20T08:19:00.000Z",
    "updated_at": "2026-06-20T08:19:00.000Z",
    "completed_at": null,
    "error": null
  },
  "input": {
    "width": 1024,
    "height": 1024,
    "image_count": 1,
    "steps": 30,
    "guidance_scale": 1,
    "negative_prompt": "低清晰度、畸形",
    "seed": 123456,
    "prompt": "一只橘猫"
  }
}
```

非文本模型请求字段：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `model` | `string` | 是 | 要测试的模型别名 |
| `prompt` | `string` | 是 | 可直接传 `prompt`，也可以放在 `input.prompt` 中 |
| `input` | `object` | 否 | 传给任务的模型参数，必须是 JSON 对象 |
| `store_output` | `boolean` | 否 | 是否存储输出文件，只有严格等于 `true` 时启用 |
| `storage_ttl_seconds` | `number` | 否 | 输出存储 TTL，默认 `86400`，范围 `1` 到 `86400`，必须是整数 |

图片模型 `input` 平台标准参数：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `prompt` | `string` | 必填 | 生图提示词。可放在顶层 `prompt`，也可放在 `input.prompt`。 |
| `image` | `string \| string[]` | 无 | 参考图片（图生图）。支持 URL（`https://...`）或 base64（`data:image/png;base64,...`）。传入单张图片时为字符串，多张时为数组。 |
| `mask` | `string` | 无 | 局部重绘遮罩图片，格式同 `image`。白色区域为重绘区域，黑色区域保留原图。仅对支持 inpaint 的上游生效。 |
| `strength` | `number` | 上游默认 | 重绘强度，取值 0~1。值越大与原图差异越大，值越小越保留原图内容。仅对支持该参数的上游生效。 |
| `width` | `number` | `1024` | 图片宽度（像素）。可通过 `/v1/models` 接口查询模型支持的尺寸。与 `aspect_ratio` 互斥。 |
| `height` | `number` | `1024` | 图片高度（像素）。可通过 `/v1/models` 接口查询模型支持的尺寸。与 `aspect_ratio` 互斥。 |
| `aspect_ratio` | `string` | 无 | 图片比例，如 `"1:1"`、`"16:9"`、`"9:16"`。网关自动从模型支持的尺寸列表中匹配。与 `width`/`height` 互斥。 |
| `quality` | `string` | 无 | 图片画质，如 `"standard"`、`"hd"`。网关优先用于从模型支持的尺寸列表中匹配分辨率；未匹配时透传给上游。取值由上游决定。可与 `aspect_ratio` 组合使用。 |
| `image_count` | `number` | `1` | 生成图片数量。兼容旧字段 `n`。 |
| `steps` | `number` | `30` | 迭代/采样步数。兼容旧字段 `num_inference_steps`。只有支持该能力的 Provider 才会生效。 |
| `guidance_scale` | `number` | `1.0` | 提示词引导强度。兼容旧字段 `cfg_scale`。只有支持该能力的 Provider 才会生效。 |
| `negative_prompt` | `string` | `""` | 反向提示词。只有支持该能力的 Provider 才会生效。 |
| `seed` | `number` | 无 | 随机种子，用于尽量复现结果，具体范围由上游决定。 |
| `response_format` | `string` | `url` | 图片返回格式，常见值为 `url` 或 `b64_json`，具体支持由 Provider 决定。 |
| `style` | `string` | 无 | 图片风格，主要用于 OpenAI 兼容类生图模型，取值由上游决定。 |
| `watermark` | `boolean` | `false` | 是否添加水印。多数第三方 OpenAI 兼容生图服务支持该标准参数；默认关闭，模型显式开启时传 `true`，用户请求显式传入时优先级最高。 |
| `provider_params` | `object` | 无 | Provider 原生参数透传区。只有当标准字段不足以表达某个上游私有参数时使用。 |

图生图说明：

- 传入 `image` 参数即可启用图生图模式。未传入 `image` 时为普通文生图。
- 如果模型的 `image_mode` 为 `text-to-image`，传入 `image` 会返回 `400` 错误。
- 如果 Provider 不支持图生图，也会返回明确错误。
- `image` 支持 URL 和 base64 两种格式。URL 由上游直接拉取；base64 由平台解码后转发。
- `mask` 用于局部重绘（inpaint），需要配合 `image` 使用。
- `strength` 控制重绘强度，取值 0~1。

图片尺寸匹配规则：

- 用户可通过 `aspect_ratio`（比例）和 `quality`（画质）让网关自动匹配具体分辨率，无需手动传 `width`/`height`。
- `aspect_ratio` 和 `width`/`height` 互斥，不能同时使用。
- 匹配优先级：`aspect_ratio + quality` 完全匹配 → 仅 `aspect_ratio` 匹配 → 仅 `quality` 匹配 → 使用默认值。
- 可通过 `/v1/models` 接口查询模型支持的 `supported_image_sizes` 列表，了解可用的比例和画质组合。

Provider 参数映射：

| 平台标准字段 | `moark-async` 上游字段 | `openai-compatible` 上游字段 | `modelscope` 上游字段 |
| --- | --- | --- | --- |
| `prompt` | `prompt` | `prompt` | `prompt` |
| `image` | `reference_image` | `image`（multipart/form-data） | `image_url`（仅图片编辑模型） |
| `mask` | `mask_image` | `mask`（multipart/form-data） | 当前不映射 |
| `strength` | `strength` | `strength` | 当前不映射 |
| `width` | `width` | `size`（格式：`{width}x{height}`） | `size`（格式：`{width}x{height}`） |
| `height` | `height` | `size`（格式：`{width}x{height}`） | `size`（格式：`{width}x{height}`） |
| `image_count` | `num_images_per_prompt` | `n` | 当前不映射（单任务一张图） |
| `n` | `num_images_per_prompt` | `n` | 当前不映射（单任务一张图） |
| `steps` | `num_inference_steps` | 非 OpenAI 标准字段；如上游兼容实现支持，可放入 `provider_params` | `steps` |
| `num_inference_steps` | `num_inference_steps` | 非 OpenAI 标准字段；如上游兼容实现支持，可放入 `provider_params` | `steps` |
| `guidance_scale` | `cfg_scale` | 非 OpenAI 标准字段；如上游兼容实现支持，可放入 `provider_params` | `guidance` |
| `cfg_scale` | `cfg_scale` | 非 OpenAI 标准字段；如上游兼容实现支持，可放入 `provider_params` | `guidance` |
| `negative_prompt` | `negative_prompt` | 非 OpenAI 标准字段；如上游兼容实现支持，可放入 `provider_params` | `negative_prompt` |
| `seed` | `seed` | 非 OpenAI 标准字段；如上游兼容实现支持，可放入 `provider_params` | `seed` |
| `response_format` | 当前不映射 | `response_format` | 当前不映射（固定返回 URL） |
| `quality` | 当前不映射 | `quality` | 当前不映射 |
| `style` | 当前不映射 | `style` | 当前不映射 |
| `loras` | 无 | 无 | `loras`（最多 6 个，权重和为 1.0） |

说明：面向用户中心和 `/v1/tasks` 调用方时，推荐优先使用平台标准字段，例如 `image_count`、`steps`、`guidance_scale`。不同上游的原生字段名不一致，平台会在 Provider 适配器中自动转换；没有明确映射的私有参数再放入 `provider_params`。

示例本地环境变量：

```bash
USER_CENTER_TOKEN=user-center-dev-only-change-me
```

默认内置一个 `openai-compatible` Provider Plugin，使用：

- `OPENAI_COMPATIBLE_API_KEY`
- `OPENAI_COMPATIBLE_BASE_URL`
- `OPENAI_COMPATIBLE_DEFAULT_MODEL`

`OPENAI_COMPATIBLE_BASE_URL` 和 `OPENAI_COMPATIBLE_DEFAULT_MODEL` 在当前默认值不变时可以省略；`OPENAI_COMPATIBLE_API_KEY` 是默认聊天补全实际调用上游所需的密钥。更多说明见 [配置说明](docs/configuration.md)。

如果需要配置多个模型和路由，可以通过 `MODEL_CONFIG_JSON` 覆盖默认配置。

## MVP 建议

第一阶段先实现：

1. 多租户、API Key、基础鉴权。
2. `POST /v1/chat/completions` OpenAI 兼容接口。
3. Provider Plugin 注册机制。
4. 一个 OpenAI 兼容 Provider Plugin。
5. 文本流式 SSE 透传和错误归一。
6. 基础用量记录和限流。
7. 异步任务接口骨架，不急于接入全部媒体能力。
