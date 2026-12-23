# 部署手册

本文档描述 **现行生产形态**：celld / workerd（2026-10-12 定版，本项目是 9 个服务里第一个迁 celld 的）。

> ⚠️ **2026-12-16 实测修正**：本文档此前写的「Node 22 + Nomad exec / 端口 3010」已过时。
> 生产实际是 **celld**（systemd `celld-teaven-ai.service`，数据面 `127.0.0.1:20010`），
> 配置文件为仓库内的 `wrangler.prod.json`。历史 Node 形态代码保留在 `src/server/node-entry.ts`，
> 仅作回退选项，不再部署。

## 现状架构

```
用户 → EdgeOne（model.chenyande.com）→ mky.aini2.cn:55555（NAT→80）
     → nginx（/etc/nginx/sites-available/teaven-ai）→ 127.0.0.1:20010
     → celld（systemd celld-teaven-ai.service，fleet bucket teaven-ai-fleet）
     → wrangler.prod.json 声明的绑定（PG / R2 / vars）
```

| 组件 | 形态 | 位置 |
| --- | --- | --- |
| 运行时 | celld 0.6.x（Workers 编程模型，nodejs_compat） | systemd `celld-teaven-ai.service` |
| 数据面 | `127.0.0.1:20010`（operator 面 20011） | fleet bucket `s3://celld-fleet/teaven-ai-fleet` |
| 配置 | `wrangler.prod.json`（celld 只读 json/jsonc） | `/opt/apps/teaven-ai/repo/wrangler.prod.json` |
| 部署记录 | `DEPLOY_RECORD.txt`（版本、源 commit、回滚点） | `/opt/apps/teaven-ai/DEPLOY_RECORD.txt` |
| 数据库 | PostgreSQL（postgres.js 直连，无连接池） | `PG_HOST=pg-primary.internal:6432`，库 `teavenai_db` |
| 对象存储 | R2（celld 原生绑定 `FILES`） + S3 兼容直连（`FILES_S3_*`） | 见 wrangler.prod.json |
| 异步任务 | 库内队列表，`triggers.crons` 每分钟驱动 `scheduled` handler | 无需 CF Queues |

健康检查：`curl http://127.0.0.1:20010/health` 返回 `{"status":"ok"}`。

## 代码是怎么跑起来的

`src/index.ts` 导出 Worker 风格的 `{ fetch, queue }`，全部路由都在这里。celld 形态经 `src/server/celld-entry.ts` 转交：

- **celld（生产）**：`celld-entry.ts` 用 postgres.js 连 PG、celld 原生 R2 绑定做 FILES，组装成 Worker 风格的 `Env` 注入 `gateway.fetch`。
- **CF Worker（回滚/调试）**：`wrangler dev` / `wrangler deploy` 直接以原生 D1 / KV / R2 / Queues 绑定运行。
- **Node 自建（历史形态，不再部署）**：`node-entry.ts` 用 node:http + node-postgres 起服务。

因此 `src/adapters/` 下的适配器（`d1-pg.ts`、`kv-pg.ts`、`r2-s3.ts`、`task-queue.ts`）是**必需件**，把 Workers 绑定接口映射到 PG/S3；`src/adapters/sql.ts` 的 `SqlExecutor` 让适配层对 PG 驱动无感知（node-postgres 与 postgres.js 共用）。它们不是残留，删除会直接让生产起不来。

## 产物与同步

celld deploy 在服务器上现场用 esbuild 打包（`celld deploy` 要求 PATH 上有 esbuild），**不依赖本地构建产物**，因此不存在「拉了代码忘构建」的问题。

服务器 repo（`/opt/apps/teaven-ai/repo`）与生产分支长期分叉：**发版不 git pull，而是把本地改动同步到服务器 repo 的 `src/` 后直接 `celld deploy`**。历史部署记录见 `/opt/apps/teaven-ai/DEPLOY_RECORD.txt`。

同步代码必须 UTF-8 二进制安全：用 tar 打包 `src/` 上传解压，不要用 PowerShell `Get-Content` 读源码再写回（GBK 误读会把中文注释编坏，esbuild 直接打包失败——历史部署踩过）。

## 发版流程

纪律：**先备份，再部署**。celld 版本指针秒级切换、无需重启进程。

```bash
# 0. 本地先过门禁（typecheck + build + celld 打包校验）
npm run release

# 1. 服务器上：备份 repo（红线）
tar -czf /tmp/backups/teavenai-pre-<feature>-$(date +%Y%m%d-%H%M%S).tar.gz -C /opt/apps/teaven-ai repo

# 2. 同步代码：本地 tar 打包 src/ → scp → 服务器解压替换
#    注意：生产机 SSH 在 50019 端口（不是 22），漏了会卡在认证
tar -czf src.tar.gz -C <本地仓库> src
scp -P 50019 src.tar.gz root@mky.aini2.cn:/tmp/src.tar.gz
ssh -p 50019 root@mky.aini2.cn "cd /opt/apps/teaven-ai/repo && rm -rf src && tar -xzf /tmp/src.tar.gz"

# 3. 部署（凭证从 /etc/celld.env 加载，绝不写进 wrangler.prod.json 或命令行回显）
ssh -p 50019 root@mky.aini2.cn "cd /opt/apps/teaven-ai/repo && set -a && . /etc/celld.env && set +a && \
  /usr/local/bin/celld deploy --config wrangler.prod.json \
    --bucket s3://celld-fleet/teaven-ai-fleet --endpoint http://127.0.0.1:8333"

# 4. 验证健康（celld 下次指针轮询 adopt，≤25 秒；curl 必须在服务器上跑，本地探测不可信）
ssh -p 50019 root@mky.aini2.cn "curl -fsS http://127.0.0.1:20010/health"
ssh -p 50019 root@mky.aini2.cn "curl -fsS -H 'Host: model.chenyande.com' http://127.0.0.1/health"
```

需要验证管理后台接口（`/admin/api/*`）时，`ADMIN_TOKEN` 在服务器 repo 的 `wrangler.prod.json` 的 `vars` 里（不在 `/etc/celld.env`，后者只有 celld 用的 S3 凭证）。取值时在服务器上用 `sed` 提取到变量再发请求，不要把值回显到终端或写进命令历史。

## 回滚

celld 同 bucket 多版本共存，回滚 = 重新部署旧版本指针（无需重启进程）：

- 从 `DEPLOY_RECORD.txt` 找到上一版本 ID（如 `05a84042de41b855`）；
- 或从备份 tar 恢复 repo 后重新 `celld deploy`。

## 配置格式：wrangler.prod.json

celld 只接受白名单顶层键（`$schema name main no_bundle compatibility_date compatibility_flags durable_objects migrations assets services triggers vars d1_databases kv_namespaces queues workflows r2_buckets worker_loaders containers define rules`），多一个键就拒绝部署（含 `routes`、`observability`）。

⚠️ 已知遗留（技术债卡 `t-mx1gr1r6`）：当前 `wrangler.prod.json` 的 `vars` 里明文存放了 PG 口令等生产密钥。按 celld 路线应全部改走 secret，迁移前请勿把该文件内容外传或提交仓库。

## CF Worker 残留：哪些保留、哪些忽略

| 文件 | 状态 | 说明 |
| --- | --- | --- |
| `wrangler.json` | 保留 | 本地 `wrangler dev` 调试用绑定配置 |
| `wrangler.prod.json` | 生产配置 | celld 部署唯一入口，勿与 wrangler.json 混用 |
| `wrangler.celld-check.jsonc` | 保留 | 仅供 `npm run check:celld` 做打包校验 |
| `src/index.ts` | 保留 | 共用 HTTP/Queue 入口 |
| `src/server/celld-entry.ts` | 生产入口 | main 指向它 |
| `src/server/node-entry.ts` | 历史形态 | 不再部署，保留回退选项 |
| `src/adapters/sql.ts` 等四个适配器 | 保留 | 自建/celld 形态必需件 |
| `src/providers/cloudflare-workers-ai.ts` | 保留 | 该上游走 Workers AI 网关 |
| `migrations/*.sql` | 保留 | D1 schema 记录；生产实际用 `migrations_pg/schema.sql` |

`.github/workflows/deploy.yml` 已改为手动触发（`workflow_dispatch`），常规发版不要用它。
