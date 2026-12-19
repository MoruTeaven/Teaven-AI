# Agents Guide

## 项目概览

Teaven AI Gateway 是一个多租户 AI API 网关。对外提供 OpenAI 兼容文本接口和统一异步任务接口，内部通过 Provider Plugin 适配不同上游模型服务。

现行生产形态是**自建 Node 22 + esbuild**（Nomad exec，端口 3010，域名 `model.chenyande.com`）。

⚠️ **这是过渡态。目标运行时已定为 celld / workerd（2026-10-12 定版，不走 Node LTS），本项目是 9 个服务里第一个迁移目标。** 迁移中必须保留 PostgreSQL + Patroni 与 HAProxy :6432（celld 官方 compat 表 Hyperdrive = No，无连接池）。路由与部署流程见 `docs/deployment.md`。

核心原则：

- 文本 LLM 使用同步 `/v1/chat/completions`，支持 OpenAI 兼容 SSE 流式响应。
- 图片、视频、文件等耗时或文件型能力统一走异步任务，不直接暴露上游协议。
- 上游差异收敛在 Provider Adapter、任务处理和配置层，避免影响对外 API。
- 密钥、上游凭证和本地真实配置不得提交到仓库。

## 技术栈

- Runtime: Node.js 22（**当前生产，过渡态**）→ 目标 celld / workerd（Workers 编程模型）
- Language: TypeScript, ESM
- Bundler: esbuild（`dist/server.js`）
- Process: Nomad `exec`，静态端口 3010
- Database: PostgreSQL + Patroni（celld 路线下**继续保留**，经 HAProxy :6432）
- Storage: Cloudflare R2（S3 兼容直连）
- Workers 形态: Wrangler 4, celld, D1, KV, R2, Queues
- 配置格式: `wrangler.json`（celld 不接受 toml）

## 常用命令

```bash
npm install
npm run release       # 发版门禁：typecheck + build + check:celld
npm run typecheck
npm run build         # esbuild → dist/server.js（Node 形态）
npm run check:celld   # celld 形态打包校验（不部署）
npm run dev:node      # 本地跑自建形态（需 PG）
npm run dev           # 本地跑 CF Worker 形态（wrangler dev）
```

本地开发前按形态复制环境变量模板：Worker 形态用 `cp .dev.vars.example .dev.vars`，自建形态参照 `deploy/.env.example` 配 `.env`。

只提交 `.dev.vars.example` 与 `deploy/.env.example` 中的占位值，不提交 `.dev.vars`、`.env` 或真实密钥。

## 重要目录

- `src/index.ts`: 共用 HTTP 入口和 Queue Consumer 入口。CF Worker 直接跑它；Node 与 celld 两种自建入口都转交它。
- `src/server/node-entry.ts`: Node 自建入口（**当前生产**），node-postgres + S3。
- `src/server/celld-entry.ts`: celld 入口（**迁移目标，已实现**），postgres.js + 原生 R2 绑定。
- `src/server/env-factory.ts`: 两种入口共用的 Env 组装。
- `src/adapters/sql.ts`: PG 驱动抽象（`SqlExecutor`）。**celld 未实现 node:net/node:tls，`pg` 在 celld 下不可用，必须走 postgres.js**；这个接口让适配层对驱动无感知。
- `src/adapters/`: 数据库与对象存储适配（`d1-pg.ts`、`kv-pg.ts`、`r2-s3.ts`、`task-queue.ts`），把 Workers 绑定映射到 PostgreSQL/S3。**迁 celld 后依然保留**——celld 替代的是平台适配层，不是数据库适配层。不要当残留删除。
- `src/routes/`: HTTP 路由处理，包括管理后台、用户中心、模型、聊天、任务、文件和图片生成。
- `src/providers/`: Provider Plugin、Provider Registry 和上游协议适配。
- `src/tasks/`: 异步任务存储、处理、事件和输出处理。
- `src/auth/`: 用户 API Key、管理员和用户中心鉴权。
- `src/http/`: 统一响应和错误处理。
- `src/admin/`: 管理后台配置与存储逻辑。
- `migrations/`: Cloudflare D1 数据库迁移（回滚形态；生产用 `migrations_pg/schema.sql`）。
- `deploy/`: 自建部署产物（`start.sh`、`deploy.nomad`、nginx 站点配置、`.env.example`）。
- `wrangler.json`: Workers 形态绑定配置。celld 只接受 json/jsonc，不接受 wrangler.toml。
- `docs/`: 技术设计、配置说明、部署手册和 Provider 插件指南。

## 关键文档

- `README.md`: 项目定位、本地开发、当前接口和使用示例。
- `docs/technical-design.md`: 架构、产品边界、数据模型和 API 设计。
- `docs/deployment.md`: 运行时路线（Node 现状 → celld 目标）、产物同步、发版（stop + run）与回滚。
- `docs/configuration.md`: 环境变量、绑定和模型配置分层。
- `docs/provider-plugin-guide.md`: 新增上游 Provider Plugin 的规范。
- `docs/image-to-image-design.md`: 图生图能力设计。

## 运行时入口

- `fetch(request, env)`: 处理 HTTP 请求，统一加 CORS、错误响应和请求 ID。
- `queue(batch, env)`: 处理异步任务队列消息，调用 `processTask` 执行后台任务。

主要公开路径：

- `GET /health`
- `GET /admin`
- `GET /account`
- `GET /v1/models`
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
- `GET /v1/files/{key}`

## 配置与密钥

本地最小配置参考 `.dev.vars.example`：

```bash
ADMIN_TOKEN=admin-dev-only-change-me
USER_CENTER_TOKEN=user-center-dev-only-change-me
DEV_API_KEY=dev-only-change-me
OPENAI_COMPATIBLE_API_KEY=sk-replace-me
OPENAI_COMPATIBLE_BASE_URL=https://api.openai.com/v1
OPENAI_COMPATIBLE_DEFAULT_MODEL=gpt-4o-mini
MOARK_API_KEY=replace-me
```

注意事项：

- 不要把真实 API Key、Token、Cookie、数据库 ID 之外的敏感凭证写入文档或代码。
- 线上密钥放 `/opt/apps/teaven-ai/.env`（权限 600，模板见 `deploy/.env.example`），由 Node `--env-file` 注入；该文件不进仓库。
- CF Worker 形态的密钥用 `wrangler secret put`。
- `credential_id` 支持 `env:SECRET_NAME` 格式，由运行时从 `Env` 读取。
- `wrangler.json` 只应保存非敏感 Worker 配置和绑定，不含密钥。**不要新增白名单外的顶层键**——celld 遇到 `observability`、`routes` 等未列出的键会直接拒绝部署（白名单见 `docs/deployment.md`）。

## 开发规范

- 保持最小正确改动，优先复用现有路由、类型和错误处理工具。
- TypeScript 使用严格模式，新增代码必须通过 `npm run typecheck`。
- 新增对外接口时，统一使用 `jsonResponse`、`errorResponse` 和 `withCors` 的响应约定。
- `/v1/*` 用户接口默认需要 Bearer Token 鉴权，不要绕过 `authenticate`，除非明确处理公开接口。
- Provider 相关变更优先扩展 `src/providers/types.ts` 中的插件能力，不要把上游私有协议泄漏到路由层。
- 媒体和文件类能力应映射到异步任务生命周期，不要新增长耗时同步返回路径。
- API Key 明文只应展示一次，持久化时保存哈希、前缀或必要元数据。
- 新增环境变量时同步更新 `.dev.vars.example`、`deploy/.env.example`、`docs/configuration.md` 和必要的类型定义。

## Provider 变更指南

新增上游通常按这个顺序处理：

1. 在 `src/providers/` 新增插件实现。
2. 在 `src/providers/registry.ts` 注册插件。
3. 在 `src/providers/types.ts` 补齐必要的能力、请求、响应或执行模式类型。
4. 在配置层加入上游实例和模型别名，不要在模型条目里直接保存密钥。
5. 更新 `docs/provider-plugin-guide.md` 或相关配置文档。

Provider Adapter 负责：

- 鉴权和上游请求构造。
- 上游响应、错误和 usage 归一。
- 流式响应解析。
- 异步任务状态映射。
- 上游文件或 base64 输出的转存决策。

## 异步任务约定

任务状态只使用：

- `queued`
- `running`
- `succeeded`
- `failed`
- `canceled`
- `expired`

实现任务相关能力时：

- 任务创建后尽快返回 `task_id`。
- 后台执行、轮询或回调结果应写回统一任务记录。
- 需要平台托管的输出写入 R2，并设置过期时间。
- 上游 URL 可以在 `store_output` 为 false 时直接返回，但要保留来源信息。
- 任务事件应记录关键状态变化，便于后台排障。

## 数据与迁移

生产使用 PostgreSQL：

- PG schema 变更追加到 `migrations_pg/schema.sql`，不要修改已发布结构。
- `src/adapters/d1-pg.ts` / `kv-pg.ts` 把代码里的 SQLite 风格 `?` 占位符转成 PG `$n`，并处理 `INSERT OR IGNORE` → `ON CONFLICT DO NOTHING`。
- R2（S3 兼容）用于文件上传、任务输出和受控下载。
- 异步任务队列是库内表，由 `src/adapters/task-queue.ts` 轮询。

CF Worker / celld 形态（当前生产未用；迁移目标）：

- `src/server/celld-entry.ts` 的 PG 连接走 **postgres.js**，不能改回 node-postgres。
- Worker isolate 随时可能被回收，`setInterval` 不保证存活——celld 侧轮询靠 `scheduled` handler（`triggers.crons`），不要改回常驻定时器。
- D1 schema 变更必须新增 `migrations/*.sql`，不要直接修改已发布迁移。
- KV 可用于管理后台配置、模型和轻量状态，但本地未绑定时可能回退到内存，仅适合开发。
- Queues 用于异步任务调度和后台处理。

## 验证要求

常规代码变更后至少运行：

```bash
npm run release      # typecheck + build + check:celld
```

`check:celld` 会验证 celld 入口在 Workers 运行时下能打包，且没把 celld 未实现的 `node:net` / `node:tls` 引进包内。

改了 Worker 绑定或 `wrangler.json` 时，再运行：

```bash
npx wrangler deploy --dry-run    # 校验 CF 配置可解析、绑定齐全
```

涉及 Worker 路由时，尽量再运行 `npm run dev`（wrangler dev）。

如果无法运行验证，需要在交付说明中写明原因和风险。

## 协作注意事项

- 不要修改 `node_modules/`、`.wrangler/`、`dist/` 或本地状态文件。
- 不要提交 `.dev.vars`、`.env`、真实密钥、生成的本地数据库文件或日志。
- 仓库可能存在未提交的用户改动，处理任务时不要回滚无关文件。
- 文档更新应保持中文为主，与现有 README 和 docs 风格一致。
- 变更公共行为时同步更新 README 或对应 `docs/` 文档。
