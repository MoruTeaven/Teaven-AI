# 配置说明

本文档说明项目当前识别的环境变量、运行时绑定，以及当前采用的"插件 -> 上游 -> 模型"配置分层。

现行生产形态是自建 Node 22 + esbuild，环境变量来自服务器上的 `.env`（模板见 `deploy/.env.example`），由 Node `--env-file` 注入。项目同时保留 Cloudflare Workers 形态用于调试与回滚。部署细节见 [部署手册](deployment.md)。

## 配置文件

| 文件 | 用途 | 是否提交真实值 |
| --- | --- | --- |
| `deploy/.env.example` | 自建（当前生产）环境变量模板。 | 只提交占位值；真实值放服务器 `/opt/apps/teaven-ai/.env`（权限 600），`.env` 不进仓库。 |
| `.dev.vars.example` | 本地 `wrangler dev` 环境变量模板。 | 只提交占位值。 |
| `.dev.vars` | 本地 `wrangler dev` 使用的环境变量。 | 不提交真实密钥。 |
| `wrangler.json` | Workers 形态绑定配置和非敏感 `vars`。 | 可以提交非敏感默认值；**不要写密钥**。 |

配置用 `wrangler.json` 而非 `wrangler.toml`：celld 官方 `docs/cloudflare-compat.md` 明确 `celld deploy` 只接受 json/jsonc，且只接受白名单内的顶层键（多一个键，含 `routes`，即拒绝部署）。完整白名单见 [部署手册](deployment.md)。

密钥不要写进 `wrangler.json` 或 `deploy/.env.example`。自建形态的密钥放服务器 `.env`，CF Worker 形态用 `wrangler secret put`。

## 本地最小配置

如果只想本地跑通默认 OpenAI 兼容聊天接口，`.dev.vars` 最少需要：

```bash
ADMIN_TOKEN=admin-dev-only-change-me
DEV_API_KEY=dev-only-change-me
OPENAI_COMPATIBLE_API_KEY=sk-replace-me
```

`OPENAI_COMPATIBLE_BASE_URL` 和 `OPENAI_COMPATIBLE_DEFAULT_MODEL` 在当前默认值不变时可以不配，因为代码里已有 fallback。

## 环境变量

| 变量 | 当前作用 | 是否必需 | 默认值 |
| --- | --- | --- | --- |
| `ADMIN_TOKEN` | 管理后台 `/admin` 的登录密码，也用于签发后台会话 Cookie。 | 访问后台必需 | 无 |
| `DEV_API_KEY` | `/v1/*` 用户接口的 Bearer Token。 | 默认鉴权模式下必需 | 无 |
| `AUTH_MODE` | 认证模式。设置为 `none` 时跳过 `/v1/*` API Key 校验。 | 可选 | `api_key` 行为 |
| `OPENAI_COMPATIBLE_API_KEY` | 当前 MVP 默认 OpenAI 兼容上游的 API Key。 | 调用默认聊天补全必需 | 无 |
| `OPENAI_COMPATIBLE_BASE_URL` | OpenAI 兼容上游的 API Base URL。请求会发到 `${BASE_URL}/chat/completions`。 | 可选 | `https://api.openai.com/v1` |
| `OPENAI_COMPATIBLE_DEFAULT_MODEL` | 未配置 `MODEL_CONFIG_JSON` 时生成默认模型别名和上游模型名。 | 可选 | `gpt-4o-mini` |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Workers AI 账号 ID。使用 `cloudflare-workers-ai` 插件且未显式配置 `base_url` 时需要。 | 可选 | 无 |
| `FILES_PUBLIC_BASE_URL` | R2 文件公开访问域名或路径前缀，用于把任务 `output[].url` 中的 R2 key 组装成完整 URL。未配置时任务查询接口使用当前请求域名生成 `/v1/files/...` 受控下载 URL。 | 可选 | 当前请求域名 + `/v1/files/` |
| `MODEL_CONFIG_JSON` | 覆盖默认上游实例和上游模型配置。 | 可选 | 自动生成一个默认上游和默认模型 |
| `PROVIDER_SECRET_ALLOWLIST` | 允许被 `credential_id: "env:SECRET_NAME"` 引用的上游 Secret 名称，逗号分隔。未配置时仅允许常见上游凭证命名，并禁止 `ADMIN_TOKEN`、`USER_CENTER_TOKEN`、`DEV_API_KEY` 等内部 Secret。 | 可选 | 默认安全白名单规则 |
| `ALLOW_INLINE_PROVIDER_CREDENTIALS` | 是否允许在配置中直接写上游 API Key。生产环境不建议启用。 | 可选 | `false` |
| `ALERT_EMAIL_TO` | 异常邮件告警的收件人邮箱。未配置时不发告警。 | 可选 | 无 |
| `TEAVEN_EMAIL_API_KEY` | Teaven Email 服务的 API Key（Bearer），用于发送告警邮件。未配置时不发告警。 | 可选 | 无 |
| `TEAVEN_EMAIL_BASE_URL` | Teaven Email 服务入口地址。 | 可选 | `https://email.chenyande.com` |
| `API_ORIGIN` | 对外可访问的完整 origin（如 `https://model.chenyande.com`）。仅用于用户中心文档示例的 URL 展示，不参与同源校验。同源校验按主机名 + 端口比较，可容忍反向代理终止 TLS 带来的 http/https 差异。 | 可选 | 无（按当前请求 URL 生成） |

## 配置分层

配置顺序应该是先配置插件和上游，再在上游下添加模型：

1. 选择 Provider Plugin，每个插件对应一种上游协议类型（如 OpenAI 兼容、异步轮询任务、异步 webhook 任务、私有协议）。
2. 配置上游实例，把插件、endpoint、区域、凭证和健康检查状态绑定到一个稳定的上游 ID。
3. 在上游实例下添加模型条目，只填写平台模型别名、上游真实模型名和模型能力。

这样可以把"怎么调用某类上游"和"这次实际调用哪个模型"拆开。同一个 OpenAI 兼容协议插件可以配置多个上游，例如 OpenAI 官方、硅基流动兼容接口、私有 vLLM 网关；同一个上游也可以承载多个平台模型别名。模型添加时不再单独填写密钥、域名或 base URL，这些只属于上游实例。

| 层级 | 保存内容 | 示例 | 用户是否可见 |
| --- | --- | --- | --- |
| 插件 | 协议转换、流式解析、任务状态映射、错误归一。 | `openai-compatible`、`modelark` | 否 |
| 上游实例 | 插件、base URL、凭证引用、区域、协议参数、状态、上游级自定义字段。 | `openai-main`、`siliconflow-cn` | 否 |
| 上游模型 | 对外模型名、上游真实模型名、能力、优先级和权重，不含密钥和域名；可带模型级自定义字段。 | `fast-chat` -> `Qwen/Qwen2.5-72B-Instruct` | 别名可见 |

配置示例：

```json
{
  "upstreams": [
    {
      "id": "openai-main",
      "name": "OpenAI official",
      "plugin_id": "openai-compatible",
      "base_url": "https://api.openai.com/v1",
      "credential_id": "env:OPENAI_API_KEY",
      "status": "active",
      "models": [
        {
          "alias": "gpt-4o-mini",
          "provider_model": "gpt-4o-mini",
          "modality": "llm",
          "supports_stream": true,
          "priority": 1,
          "weight": 100,
          "status": "active"
        }
      ]
    },
    {
      "id": "siliconflow-cn",
      "name": "SiliconFlow CN",
      "plugin_id": "openai-compatible",
      "base_url": "https://api.siliconflow.cn/v1",
      "credential_id": "env:SILICONFLOW_API_KEY",
      "status": "active",
      "models": [
        {
          "alias": "fast-chat",
          "provider_model": "Qwen/Qwen2.5-72B-Instruct",
          "modality": "llm",
          "supports_stream": true,
          "priority": 1,
          "weight": 100,
          "status": "active"
        }
      ]
    },
    {
      "id": "internal-llm",
      "name": "Internal LLM",
      "plugin_id": "internal-llm",
      "base_url": "https://llm.internal.example",
      "credential_id": "env:INTERNAL_LLM_TOKEN",
      "config": {
        "signing": "hmac-v1"
      },
      "status": "active",
      "models": [
        {
          "alias": "private-chat",
          "provider_model": "chat-prod",
          "modality": "llm",
          "supports_stream": false,
          "priority": 1,
          "weight": 100,
          "status": "active"
        }
      ]
    }
  ]
}
```

当前代码使用 `GatewayConfig.upstreams[]` 作为配置入口。运行时会把 `upstreams[].models[]` 归一化为可查询的模型路由，用于 `/v1/models`、聊天补全转发、后台健康检查和用量记录。

## OpenAI 兼容配置

`openai-compatible` 是当前内置的 Provider Plugin，用来代理所有兼容 OpenAI `chat/completions` 协议的上游。

请求流程如下：

1. 用户请求 `POST /v1/chat/completions`，请求体里的 `model` 是平台模型别名。
2. 网关读取 `MODEL_CONFIG_JSON`。如果没有配置，则用 `OPENAI_COMPATIBLE_DEFAULT_MODEL` 自动生成一个默认上游和默认模型。
3. 网关在 `upstreams[].models[]` 中按模型别名找到上游模型条目，选择优先级最小的 active 条目。
4. 网关从所属上游实例读取 `plugin_id`、`base_url`、`credential_id` 和协议参数。
5. 网关把请求转发到上游 `base_url + /chat/completions`，并把请求体里的 `model` 改成上游模型条目的 `provider_model`。

默认情况下，不配置 `MODEL_CONFIG_JSON` 时等价于下面这份配置：

```json
{
  "upstreams": [
    {
      "id": "openai-compatible-default",
      "name": "OpenAI Compatible Default",
      "plugin_id": "openai-compatible",
      "base_url": "https://api.openai.com/v1",
      "credential_id": "env:OPENAI_COMPATIBLE_API_KEY",
      "status": "active",
      "models": [
        {
          "alias": "gpt-4o-mini",
          "provider_model": "gpt-4o-mini",
          "modality": "llm",
          "supports_stream": true,
          "priority": 1,
          "weight": 100,
          "status": "active"
        }
      ]
    }
  ]
}
```

因此，当前 `wrangler.json` 里的这两项只是显式写出了代码默认值：

```json
{
  "vars": {
    "OPENAI_COMPATIBLE_BASE_URL": "https://api.openai.com/v1",
    "OPENAI_COMPATIBLE_DEFAULT_MODEL": "gpt-4o-mini"
  }
}
```

如果你只用 OpenAI 官方接口，并且默认模型就是 `gpt-4o-mini`，这两项可以删掉，不影响当前默认行为。

## Cloudflare Workers AI 配置

`cloudflare-workers-ai` 是内置的 Cloudflare Workers AI 文本 Provider Plugin，调用 Cloudflare 官方 OpenAI 兼容入口：

```text
https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1/chat/completions
```

配置要求：

- `credential_id` 指向 Cloudflare API Token，建议使用 `env:CLOUDFLARE_API_TOKEN`。
- `account_id` 与 API Token 是配对的：**推荐写在该凭证的 `config.account_id` 中**（管理后台凭证池里每个 key 都能单独填账号 ID，这样凭证池才能混用多个 Cloudflare 账号）；也兼容写在上游级 `config.account_id`，或通过环境变量 `CLOUDFLARE_ACCOUNT_ID` 提供。解析优先级：凭证级 → 上游级 → 环境变量。管理后台选中 Cloudflare 插件后，凭证池每一项会出现「Cloudflare 账号 ID」输入框。
- `provider_model` 使用 Workers AI 模型名，例如 `@cf/meta/llama-3.1-8b-instruct`。
- 如需走自定义代理或 Cloudflare AI Gateway OpenAI 兼容地址，可直接设置 upstream 的 `base_url`，此时不会读取 `account_id`。

示例：

```json
{
  "upstreams": [
    {
      "id": "cloudflare-workers-ai",
      "name": "Cloudflare Workers AI",
      "plugin_id": "cloudflare-workers-ai",
      "credential_id": "env:CLOUDFLARE_API_TOKEN",
      "credentials": [
        {
          "id": "acc-a",
          "credential_id": "env:CF_TOKEN_A",
          "config": { "account_id": "account-id-for-token-a" }
        },
        {
          "id": "acc-b",
          "credential_id": "env:CF_TOKEN_B",
          "config": { "account_id": "account-id-for-token-b" }
        }
      ],
      "status": "active",
      "models": [
        {
          "alias": "cf-llama-3.1-8b",
          "provider_model": "@cf/meta/llama-3.1-8b-instruct",
          "modality": "llm",
          "supports_stream": true,
          "priority": 1,
          "weight": 100,
          "status": "active"
        }
      ]
    }
  ]
}
```

本地 `.dev.vars` 示例：

```bash
CLOUDFLARE_ACCOUNT_ID=your-cloudflare-account-id
CLOUDFLARE_API_TOKEN=your-cloudflare-api-token
PROVIDER_SECRET_ALLOWLIST=OPENAI_COMPATIBLE_API_KEY,CLOUDFLARE_API_TOKEN
```

请求时仍使用平台统一的 OpenAI 兼容接口：

```json
{
  "model": "cf-llama-3.1-8b",
  "messages": [{ "role": "user", "content": "hello" }]
}
```

## 自定义字段注入（custom_fields）

部分 OpenAI 兼容上游要求在请求体里带自有参数（例如 `app_id`、`enable_thinking`、`channel` 等），而这些字段不属于平台对外统一的 OpenAI 兼容接口。为此可在配置的两个层级声明 `custom_fields`，网关转发 `/v1/chat/completions` 时自动把它们合并进上游请求体：

- **上游级** `upstream.custom_fields`：作用于该上游下的所有模型。
- **模型级** `upstream.models[].custom_fields`：只作用于该模型条目，优先于上游级同名项。

合并优先级（由低到高）：**上游级 → 模型级 → 用户请求体**。配置提供默认值，调用方显式传入的同名字段始终生效。`model`、`messages`、`stream` 属于协议核心字段，禁止由配置注入——`model` 由路由阶段改写为上游真实模型名，不受请求或配置影响。

`custom_fields` 必须是 JSON 对象（非数组），留空或 `{}` 表示不注入。管理后台「上游」和「模型」编辑弹窗均提供「自定义字段」文本框，可直接以 JSON 编辑；高级用户也可在 `MODEL_CONFIG_JSON` 中声明。

配置示例：给硅基流动上游统一注入 `app_id`，并给某个模型单独开启思考模式：

```json
{
  "upstreams": [
    {
      "id": "siliconflow-cn",
      "plugin_id": "openai-compatible",
      "base_url": "https://api.siliconflow.cn/v1",
      "credential_id": "env:SILICONFLOW_API_KEY",
      "custom_fields": { "app_id": "my-app" },
      "status": "active",
      "models": [
        {
          "alias": "deep-chat",
          "provider_model": "deepseek-ai/DeepSeek-V3",
          "modality": "llm",
          "custom_fields": { "enable_thinking": true },
          "status": "active"
        }
      ]
    }
  ]
}
```

用户正常调用即可，无需感知注入字段：

```json
{
  "model": "deep-chat",
  "messages": [{ "role": "user", "content": "hello" }]
}
```

实际发给上游的请求体会额外带上 `app_id: "my-app"` 和 `enable_thinking: true`。若用户在请求中显式传了 `enable_thinking: false`，则以用户的值为准。

注意：`custom_fields` 仅用于补充上游私有参数，不应写入密钥等敏感信息（密钥请走 `credential_id`）。该能力目前作用于 OpenAI 兼容文本接口；图片等异步任务仍使用 `provider_params` 透传。

## 什么时候需要改这些变量

| 场景 | 应该改什么 |
| --- | --- |
| 只接 OpenAI 官方接口 | 只配置 `OPENAI_COMPATIBLE_API_KEY` 即可。 |
| 改默认模型 | 设置 `OPENAI_COMPATIBLE_DEFAULT_MODEL`，例如 `gpt-4.1-mini`。 |
| 接其他 OpenAI 兼容服务 | 设置 `OPENAI_COMPATIBLE_BASE_URL`、`OPENAI_COMPATIBLE_DEFAULT_MODEL` 和对应 API Key。 |
| 接 Cloudflare Workers AI | 配置 `MODEL_CONFIG_JSON` 使用 `cloudflare-workers-ai` 插件，并设置 `CLOUDFLARE_ACCOUNT_ID` 与 `CLOUDFLARE_API_TOKEN`。 |
| 暴露多个模型别名 | 配置 `MODEL_CONFIG_JSON`，在对应上游的 `models[]` 下添加模型条目。 |
| 不想在本地传 Bearer Token | 设置 `AUTH_MODE=none`。不要在线上使用。 |

## MODEL_CONFIG_JSON

`MODEL_CONFIG_JSON` 当前用于替代自动生成的默认上游和模型配置。它适合配置多个插件、多个上游、多个模型别名或不同上游模型名。

字段含义：

| 字段 | 位置 | 含义 |
| --- | --- | --- |
| `upstreams` | 根对象 | 上游实例数组。 |
| `id` | upstream | 上游实例 ID，例如 `openai-main`。 |
| `name` | upstream | 管理后台展示名。 |
| `plugin_id` | upstream | Provider Plugin ID。不同的插件处理不同的上游协议（如 OpenAI 兼容、异步轮询、webhook 等）。 |
| `base_url` | upstream | 上游 API Base URL。 |
| `credential_id` | upstream | 上游默认凭证（兼容旧配置，凭证池为空时使用）。管理后台编辑表单不再单独提供该输入框，统一在下方凭证池录入；编辑旧配置时默认凭证会自动带入凭证池。 |
| `credentials` | upstream | 多凭证池数组（可选）。配置后调用时按权重随机挑选可用 key，超额自动跳过。详见下方「多凭证池与配额上限」章节。 |
| `config` | upstream | 协议相关的非密钥配置，例如 region、api_version、poll_interval_seconds。 |
| `custom_fields` | upstream | 上游级自定义字段（JSON 对象），转发时注入请求体，作用于该上游下所有模型。详见「自定义字段注入」。 |
| `models` | upstream | 添加到该上游实例下的模型条目数组。 |
| `alias` | upstream model | 对用户暴露的模型名。 |
| `provider_model` | upstream model | 上游真实模型名。 |
| `modality` | upstream model | 模型能力模态：`llm`、`embedding`（嵌入/向量）、`translation`、`ocr`、`image_generation`、`video_generation`、`music_generation`、`asr`、`tts`、`file`。旧版 `text`/`image`/`video`/`audio` 读取时自动归一为新模态（`audio` 按输入/输出类型推断为 `asr` 或 `tts`）。 |
| `input_types` | upstream model | 模型可接受的媒体输入类型（多选）：`text`、`image`、`audio`、`video`、`file`。未配置时按 `modality` 推断：LLM/翻译/音乐生成/TTS/嵌入→文本；图片生成→文生图为文本、图生图补充图片；OCR→图片；视频生成→文本；ASR→音频；文件处理→文件。 |
| `output_types` | upstream model | 模型可产出的媒体输出类型（多选）：`text`、`image`、`audio`、`video`、`file`。未配置时按 `modality` 推断：LLM/翻译/OCR/ASR/嵌入→文本；图片生成→图片；视频生成→视频；音乐生成/TTS→音频；文件处理→文件。 |
| `reasoning_type` | upstream model | 思考链分类：`standard`（默认，不输出思考链）或 `reasoning`（推理模型，输出思考链）。 |
| `supports_stream` | upstream model | 是否允许 `stream: true`。 |
| `priority` | upstream model | 同一别名跨多个上游时的优先级。 |
| `weight` | upstream model | 同一优先级下的权重。 |
| `status` | upstream/upstream model | `disabled` 会禁用上游或模型条目。未设置视为 active。 |
| `input_price` | upstream model | 输入价格（提示词 / 输入 Token），非负数字字符串，可选。 |
| `output_price` | upstream model | 输出价格（生成内容 / 输出 Token），非负数字字符串，可选。 |
| `cache_price` | upstream model | 缓存命中价格（缓存输入 Token），非负数字字符串，可选。 |
| `price_unit` | upstream model | 三档价格共用的计费单位：`per_1m_tokens`（元 / 1M Token，默认）、`per_call`（元 / 次）或 `per_second`（元 / 秒，适用于视频、音频等按时长计费的模型）。 |
| `price_time_rules` | upstream model | 时间段价格规则（可选）：数组，每项含 `start` / `end`（`HH:MM`，`end` 可取 `24:00`，`end` 小于 `start` 表示跨午夜）、可选 `name` 与 `days`（1~7，1=周一，不填表示每天），以及该时段的 `input_price` / `output_price` / `cache_price`（至少一项）。多条重叠时取配置顺序中第一条命中的；仅作价格标记。 |
| `price_tiers` | upstream model | 阶梯价格档位（可选）：数组，每项含 `up_to`（含上限，正数，按升序严格递增，仅最后一档可不填表示以上不封顶）与该档的 `input_price` / `output_price` / `cache_price`（至少一项）；按计费周期内用量落档取价。 |
| `price_timezone` | upstream model | 时间段规则的计费时区（IANA 时区名，可选，默认 `Asia/Shanghai`）。 |
| `price` | upstream model | 旧版单一价格（已弃用）。读取时视为输入与输出同价，保存时自动展开为 `input_price` / `output_price`。 |
| `custom_fields` | upstream model | 模型级自定义字段（JSON 对象），转发时注入请求体，优先于上游级。详见「自定义字段注入」。 |
| `watermark` | upstream model | 图片模型的水印开关：`true` 开启、`false` 关闭、不设置则默认关闭。生图请求注入 `watermark` 字段，用户显式传入的同名字段优先级更高。 |
| `context_length` | upstream model | 上下文窗口长度（token），可由上游模型列表同步；未提供时为 `null`（对外 `/v1/models`）。 |
| `upstream_meta` | upstream model | 拉取上游模型列表时带回的元数据（可选，仅展示/参考，不参与路由与计费）：`name`（上游显示名）、`owned_by`（归属）、`description`（描述）、`context_length`（上下文长度）、`pricing`（上游原始价格，结构因上游而异，原样保留）、`upstream_type`（上游原始类型描述，如 `text+image->text`、`Text-to-Image`）。价格与上下文长度会同时同步到模型条目的 `input_price` / `output_price` / `cache_price` / `price_unit` / `context_length`。 |

示例：对外暴露 `fast-chat`，实际调用上游 `gpt-4o-mini`：

```json
{
  "upstreams": [
    {
      "id": "openai-main",
      "name": "OpenAI official",
      "plugin_id": "openai-compatible",
      "base_url": "https://api.openai.com/v1",
      "credential_id": "env:OPENAI_COMPATIBLE_API_KEY",
      "status": "active",
      "models": [
        {
          "alias": "fast-chat",
          "provider_model": "gpt-4o-mini",
          "modality": "llm",
          "supports_stream": true,
          "priority": 1,
          "weight": 100,
          "status": "active"
        }
      ]
    }
  ]
}
```

配置后，用户请求时应使用平台别名：

```json
{
  "model": "fast-chat",
  "messages": [{ "role": "user", "content": "hello" }]
}
```

### 多凭证池与配额上限

`MODEL_CONFIG_JSON` 的 upstream 还支持 `credentials` 字段，可为同一个上游配置多个 API key。配置后：

- 调用时按 `weight` 加权随机挑选一个 `status: "active"` 的凭证
- 每次调用前先检查该凭证在当前窗口的累计用量是否超额，超额则跳过该凭证
- 若所有凭证都超额或不可用，请求失败并返回 `No available credential`
- 凭证池为空（未配置 `credentials`）时回退到上游的默认 `credential_id`，保持向后兼容

`credential_ref` 字段（格式为 `<upstream_id>:<credential.id>`）会写入用量记录和异步任务事件，便于通过 `request_id` / `task_id` 反查实际使用的 key。**注意**：`credential_ref` 只包含 tracking ID，不包含真实密钥，可安全出现在日志中。

#### 凭证字段

| 字段 | 含义 |
| --- | --- |
| `id` | 凭证跟踪 ID（非密钥），用于 `credential_ref` 拼接和日志定位。同一 upstream 内不能重复。缺失时自动按索引生成 `key1` / `key2` ... |
| `label` | 备注名（可选），例如「主账号」「免费额度」。仅用于管理后台展示。 |
| `credential_id` | 真实凭证引用，与 upstream 的 `credential_id` 字段格式一致：`env:SECRET_NAME`。默认禁止直接填 `sk-...`，如需兼容旧配置必须显式设置 `ALLOW_INLINE_PROVIDER_CREDENTIALS=true`。 |
| `weight` | 加权随机的权重，默认 1。设为 0 或负数等价于不参与抽取。 |
| `status` | `active` / `disabled`，未设置视为 active。 |
| `limits` | 配额上限数组（可选）。每个元素描述一个时间窗口的请求数或 Token 数上限。 |

#### 配额上限字段

每个 `limits[]` 元素支持以下字段：

| 字段 | 含义 |
| --- | --- |
| `window` | 时间窗口类型：`hour`（整点重置）/ `day`（每日 00:00 重置）/ `week`（ISO 周一 00:00 重置）/ `month`（每月 1 日 00:00 重置）。同一凭证内同窗口不能重复。 |
| `max_requests` | 该窗口内最大请求数（可选，非负整数）。 |
| `max_tokens` | 该窗口内最大 Token 数（可选，非负整数）。 |

`max_requests` 和 `max_tokens` 至少配置一个。配额计数使用固定窗口算法（非滑动窗口）：

- `hour`：按整点重置（例如 14:23 的请求计入 `14` 窗口，15:00 后归零）
- `day` / `week` / `month`：按本地服务器时间（UTC）的日 / ISO 周 / 月边界重置

配额计数存储在 D1 的 `credential_usage_counters` 表（PK: `credential_ref + window_type + window_key`），每次调用 O(1) 累加。配额检查失败（如 D1 不可用）不会阻断请求，凭证会被当作「可用」处理，避免计量基础设施故障引发服务中断。

#### 配置示例

为 OpenAI 上游配置 3 个 key：主账号高权重无限制、备用账号低权重日限 1000 次、免费额度账号小时限 100 次：

```json
{
  "upstreams": [
    {
      "id": "openai-main",
      "name": "OpenAI 多账号池",
      "plugin_id": "openai-compatible",
      "base_url": "https://api.openai.com/v1",
      "credential_id": "env:OPENAI_COMPATIBLE_API_KEY",
      "credentials": [
        {
          "id": "primary",
          "label": "主账号（无限额）",
          "credential_id": "env:OPENAI_PRIMARY_KEY",
          "weight": 10,
          "status": "active"
        },
        {
          "id": "backup",
          "label": "备用账号（日限 1000 次）",
          "credential_id": "env:OPENAI_BACKUP_KEY",
          "weight": 3,
          "limits": [
            { "window": "day", "max_requests": 1000 }
          ]
        },
        {
          "id": "free",
          "label": "免费额度（小时 100 次 + 月 5 万 Token）",
          "credential_id": "env:OPENAI_FREE_KEY",
          "weight": 1,
          "limits": [
            { "window": "hour", "max_requests": 100 },
            { "window": "month", "max_tokens": 50000 }
          ]
        }
      ],
      "models": [
        {
          "alias": "fast-chat",
          "provider_model": "gpt-4o-mini",
          "modality": "llm",
          "status": "active"
        }
      ]
    }
  ]
}
```

#### 调用链中的 credential_ref 排错

每次请求实际命中某个凭证后，`credential_ref` 会出现在以下位置：

1. **`usage_records.credential_ref`**：通过 `request_id` 关联到具体凭证
2. **`async_tasks.credential_ref`**：异步任务记录顶层字段
3. **`async_tasks.provider_context.credential_ref`**：consumer 轮询时复用同一个 key
4. **任务事件 `task.created` / `poll.started` / `upstream.create.started`** 的 `credential_ref` 字段：可在 `GET /v1/tasks/:id` 返回的 events 数组中查看

排错示例：用户反馈某次请求 5xx，从请求日志拿到 `request_id` 后，在管理后台「用量」Tab 或 D1 中查询 `SELECT * FROM usage_records WHERE request_id = ?`，即可看到 `credential_ref` 字段，定位到具体哪个 key 出问题。

### 模型分组（model_groups）

`MODEL_CONFIG_JSON` 还支持 `model_groups` 字段，把多个同模态的模型别名组合成一个对外别名。用户调用时填组别名，平台按权重随机挑选一个成员执行；成员调用失败（5xx / 429 / 网络错误）时自动回退到 `fallback_member_alias`。

响应里的 `model` 字段返回组别名；但 `usage_records.model` / `async_tasks.model` 字段记录实际命中的成员别名，并通过 `requested_model` 字段保留组别名，便于通过 `request_id` 反查。

| 字段 | 含义 |
| --- | --- |
| `alias` | 用户调用时填写的组别名，不可与已有模型别名冲突。 |
| `name` | 显示名（可选）。 |
| `kind` | 分组种类：`model_group`（模型组，默认）或 `aggregation`（聚合组）。 |
| `modality` | 组模态，所有成员必须同模态。 |
| `status` | `active` / `disabled`，未设置视为 active。 |
| `description` | 分组说明（可选）。 |
| `fallback_member_alias` | 失败回退成员别名，必须存在于 `members` 中（可选）。 |
| `input_price` | 组输入价格（可选）。 |
| `output_price` | 组输出价格（可选）。 |
| `cache_price` | 组缓存命中价格（可选）。 |
| `price_unit` | 组三档价格共用的计费单位：`per_1m_tokens`（元 / 1M Token）、`per_call`（元 / 次）或 `per_second`（元 / 秒）。 |
| `price_time_rules` | 组时间段价格规则（可选），格式同上游模型。 |
| `price_tiers` | 组阶梯价格档位（可选），格式同上游模型。 |
| `price_timezone` | 组时间段规则的计费时区（IANA 时区名，可选，默认 `Asia/Shanghai`）。 |
| `price` | 旧版组单一价格（已弃用），读取时视为输入与输出同价。 |
| `members` | 成员数组，每个成员含 `alias`（必须已存在）和 `weight`（默认 1，>0 才参与抽取）。 |

默认三组别名 `tier:advanced` / `tier:standard` / `tier:basic` 各只能存在一个；也支持任意自定义组别名。推荐通过管理后台「模型分组」Tab 可视化维护，或调用 `/admin/api/model-groups` 系列接口管理。

```json
{
  "upstreams": [ /* ... */ ],
  "model_groups": [
    {
      "alias": "tier:advanced",
      "name": "高级模型组",
      "kind": "model_group",
      "modality": "llm",
      "status": "active",
      "input_price": "0.5",
      "output_price": "2",
      "cache_price": "0.25",
      "price_unit": "per_1m_tokens",
      "fallback_member_alias": "fast-chat",
      "members": [
        { "alias": "fast-chat", "weight": 3 },
        { "alias": "deep-chat", "weight": 1 }
      ]
    }
  ]
}
```

调用示例（model 字段填组别名）：

```json
{
  "model": "tier:advanced",
  "messages": [{ "role": "user", "content": "hello" }]
}
```

## 运行时绑定

这些不是普通 `[vars]`，而是运行时注入的绑定对象。当前代码会识别以下绑定名称：

| 绑定 | 当前作用 | 自建形态的实现 |
| --- | --- | --- |
| `AI_GATEWAY_KV` | 保存后台模型配置、用户、API Key 哈希、用量记录和异步任务记录。未绑定时退回内存存储，跨进程可能丢失。 | `src/adapters/kv-pg.ts` → PostgreSQL |
| `TASK_QUEUE` | 创建异步任务后发送队列消息。未绑定时只保存任务，不入队。 | `src/adapters/task-queue.ts` → 库内队列表 + 进程内轮询 |
| `DB` | 后台状态、租户、API Key、配额、计费和异步任务记录的持久化。 | `src/adapters/d1-pg.ts` → PostgreSQL |
| `FILES` | R2 文件转存和受控读取。任务输出转存后会以 R2 object key 存储，查询任务时返回带域名的访问 URL。 | `src/adapters/r2-s3.ts` → S3 兼容客户端 |

CF Worker / celld 形态下这四个名称对应原生 D1 / KV / Queues / R2 绑定，见 `wrangler.json`。

管理后台会展示这些绑定是否存在，并在缺少关键配置时给出 warning。

## 线上部署建议

### 自建形态（现行生产）

全部配置放服务器上的 `/opt/apps/teaven-ai/.env`，权限 600，不进仓库：

```bash
PORT=3010
DATABASE_URL=postgresql://user:password@host:5432/dbname
S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
S3_BUCKET=teaven-ai
S3_REGION=auto
ADMIN_TOKEN=...
USER_CENTER_TOKEN=...
DEV_API_KEY=...
```

`OPENAI_COMPATIBLE_BASE_URL` 和 `OPENAI_COMPATIBLE_DEFAULT_MODEL` 有代码内默认值，不配也能跑。

拉代码后必须 `npm run build` 再重启，`dist/` 不进仓库。详见 [部署手册](deployment.md)。

### CF Worker / celld 形态（回滚与迁移目标）

非敏感默认值可以放在 `wrangler.json` 的 `vars`：

```json
{
  "vars": {
    "OPENAI_COMPATIBLE_BASE_URL": "https://api.openai.com/v1",
    "OPENAI_COMPATIBLE_DEFAULT_MODEL": "gpt-4o-mini"
  }
}
```

敏感值用 Secret：

```bash
wrangler secret put ADMIN_TOKEN
wrangler secret put DEV_API_KEY
wrangler secret put OPENAI_COMPATIBLE_API_KEY
wrangler secret put CLOUDFLARE_API_TOKEN
```

CF 部署已改为手动触发（`.github/workflows/deploy.yml` 的 `workflow_dispatch`），常规发版不要用它。celld 部署用 `celld deploy`，读同一份 `wrangler.json`。

## 模力方舟异步接口配置

`moark-async` 是用于对接模力方舟（Gitee AI）异步图像生成接口的 Provider Plugin。

### 请求流程

1. 用户请求 `POST /v1/async/images/generations`，请求体中指定 `model` 为平台模型别名。
2. 网关根据配置找到对应的上游实例和提供者插件。
3. 网关将请求转发到模力方舟的异步接口 `POST /v1/async/images/generations`。
4. 模力方舟返回 `task_id` 和异步任务状态。
5. 网关创建本地异步任务记录并返回 `202 Accepted` 和 `task_id` 给用户。
6. 用户可通过 `GET /v1/tasks/{task_id}` 查询任务状态。
7. 后台通过异步队列对已发送到上游的任务进行轮询，获取最终结果。
8. `store_output` 未显式传入时按 API Key 的转存设置执行（默认转存，下载并转存到 R2 后返回平台链接）；Key 设置为不转存时直接返回上游 URL，省去转存耗时；请求显式传入的 `store_output` 优先级最高。

### 配置示例

```json
{
  "upstreams": [
    {
      "id": "moark-image-gen",
      "name": "Moark Async Image Generation",
      "plugin_id": "moark-async",
      "base_url": "https://ai.gitee.com/api/v1",
      "credential_id": "env:MOARK_API_KEY",
      "status": "active",
      "models": [
        {
          "alias": "Qwen-Image",
          "provider_model": "Qwen-Image",
          "modality": "image_generation",
          "supports_async": true,
          "priority": 1,
          "weight": 100,
          "status": "active"
        }
      ]
    }
  ]
}
```

### 环境变量配置

在 `.dev.vars` 或 Cloudflare Secret 中设置 API Key：

```bash
MOARK_API_KEY=your-moark-api-key
```

### 请求示例

创建异步图像生成任务：

```bash
curl -X POST http://localhost:8787/v1/async/images/generations \
  -H "Authorization: Bearer dev-only-change-me" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "Qwen-Image",
    "prompt": "A beautiful sunset over mountains",
    "n": 1,
    "width": 1024,
    "height": 1024,
    "response_format": "url",
    "store_output": false
  }'
```

响应示例（202 Accepted）：

```json
{
  "id": "task_abc123def456",
  "object": "task",
  "type": "image_generation",
  "status": "queued",
  "created_at": "2026-06-16T15:30:00Z",
  "updated_at": "2026-06-16T15:30:00Z"
}
```

### 支持的模型属性

- `supports_async`：标记该模型是否支持异步模式（必须为 `true`）。
- `modality`：模式必须为 `image_generation`。
- 其他属性与同步接口相同。

### 关键字段说明

| 字段 | 含义 | 示例 |
| --- | --- | --- |
| `supports_async` | 模型是否支持异步执行 | `true` |
| `modality` | 模型能力模态，图像生成应为 `image_generation` | `"image_generation"` |
| `plugin_id` | 提供者插件 ID | `"moark-async"` |
| `base_url` | 模力方舟 API Base URL | `"https://ai.gitee.com/api/v1"` |
| `credential_id` | API 凭证配置引用 | `"env:MOARK_API_KEY"` |

默认创建路径为 `/async/images/generations`，默认轮询路径为 `/task/{task_id}`。如果上游路径发生变化，可在 upstream 的 `config` 中覆盖：`create_url`、`poll_url`，或 `create_path`、`poll_path`。`poll_url` / `poll_path` 中可使用 `{task_id}` 占位符。

## ModelScope（魔搭社区）配置

`modelscope` 用于对接 [魔搭社区 API-Inference](https://www.modelscope.cn/docs/model-service/API-Inference/intro)，同一个插件同时覆盖文本和图片两条链路：

| 能力 | 上游接口 | 网关入口 |
| --- | --- | --- |
| 文本对话 | `POST /v1/chat/completions`（OpenAI 兼容，支持 SSE） | `POST /v1/chat/completions` |
| 图片生成/编辑 | `POST /v1/images/generations` + `GET /v1/tasks/{task_id}` | `POST /v1/async/images/generations` |

魔搭只以异步任务出图：带 `X-ModelScope-Async-Mode: true` 提交后仅返回 `task_id`，网关再以 `X-ModelScope-Task-Type: image_generation` 轮询任务，成功后从 `output_images` 取结果。因此魔搭的图片模型必须走异步任务入口，不能用同步的 `/v1/images/generations`，也不要用 `openai-compatible` 插件硬转发。

### 前置条件

- 魔搭账号已绑定阿里云并完成实名认证，否则 API-Inference 不可用。
- 在 <https://modelscope.cn/my/myaccesstoken> 创建 Access Token。
- 模型需在 [AIGC 模型列表](https://www.modelscope.cn/aigc/models)（图片）中支持 API 调用，文本模型以模型页面的 API-Inference 示例为准。

### 环境变量

```bash
PROVIDER_SECRET_ALLOWLIST=...,MODELSCOPE_API_KEY
MODELSCOPE_API_KEY=your-modelscope-access-token
```

`MODELSCOPE_API_KEY` 必须同时出现在 `PROVIDER_SECRET_ALLOWLIST` 中，否则 `env:MODELSCOPE_API_KEY` 会被拒绝。

### 配置示例

```json
{
  "upstreams": [
    {
      "id": "modelscope-cn",
      "name": "魔搭社区",
      "plugin_id": "modelscope",
      "base_url": "https://api-inference.modelscope.cn/v1",
      "credential_id": "env:MODELSCOPE_API_KEY",
      "status": "active",
      "models": [
        {
          "alias": "Qwen3.5-35B-A3B",
          "provider_model": "Qwen/Qwen3.5-35B-A3B",
          "modality": "llm",
          "supports_stream": true,
          "priority": 1,
          "weight": 100,
          "status": "active"
        },
        {
          "alias": "Qwen-Image",
          "provider_model": "Qwen/Qwen-Image",
          "modality": "image_generation",
          "image_mode": "text-to-image",
          "priority": 1,
          "weight": 100,
          "status": "active"
        },
        {
          "alias": "Qwen-Image-Edit",
          "provider_model": "Qwen/Qwen-Image-Edit",
          "modality": "image_generation",
          "image_mode": "both",
          "priority": 1,
          "weight": 100,
          "status": "active"
        }
      ]
    }
  ]
}
```

`base_url` 填根域名 `https://api-inference.modelscope.cn`、带版本段 `https://api-inference.modelscope.cn/v1` 或误填成完整生图地址都可以，插件会归一成服务根地址再拼路径。

图生图需要模型在魔搭侧支持图片编辑，且模型 `image_mode` 不能是 `text-to-image`（否则网关会直接拒绝带图请求）。上传参考图时插件会把 `image` 映射成 `image_url`：单张传字符串，多张传数组，支持公网 URL 和 base64 data URI。

### 请求示例

文本：

```bash
curl -X POST http://localhost:3010/v1/chat/completions \
  -H "Authorization: Bearer dev-only-change-me" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "Qwen3.5-35B-A3B",
    "messages": [{"role": "user", "content": "用一句话介绍魔搭社区"}],
    "stream": true
  }'
```

图片（异步任务）：

```bash
curl -X POST http://localhost:3010/v1/async/images/generations \
  -H "Authorization: Bearer dev-only-change-me" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "Qwen-Image",
    "prompt": "A golden cat sitting on a windowsill, soft morning light",
    "width": 1024,
    "height": 1024,
    "steps": 30,
    "guidance_scale": 4,
    "store_output": false
  }'
```

返回 `202` 和平台 `task_id`，之后用 `GET /v1/tasks/{task_id}` 查询；任务成功时 `output` 里是上游图片 URL 或平台链接（是否转存由请求显式 `store_output`、API Key 转存设置依次决定）。

### 参数映射

| 平台标准字段 | `modelscope` 上游字段 | 说明 |
| --- | --- | --- |
| `prompt` | `prompt` | 必填，英文提示词效果通常更好 |
| `negative_prompt` | `negative_prompt` | 空字符串不下发 |
| `width` + `height` | `size`（`WxH`） | 也可直接传 `size` 字符串 |
| `steps` | `steps` | 上游范围 1~100 |
| `guidance_scale` | `guidance` | 上游范围 1.5~20 |
| `seed` | `seed` | 范围 0~2^31-1 |
| `image` | `image_url` | 图生图，仅图片编辑模型支持 |
| `loras` | `loras` | 最多 6 个，权重之和为 1.0 |
| `image_count` / `n` | 不映射 | 魔搭单任务只产出一张图，批量请多次提交 |
| `mask` / `strength` | 不映射 | 上游没有遮罩与重绘强度参数 |
| `response_format` | 不映射 | 上游固定返回图片 URL |

不在此表内的上游私有参数（例如某个模型特有的开关）通过 `provider_params` 透传，`model`、`prompt` 始终以平台路由为准。

### 现状与限制

- 轮询间隔 5 秒，单个任务最多轮询 300 次（约 25 分钟）；上游 `PENDING`/`RUNNING` 继续等待，`SUCCEED` 取结果，`FAILED` 失败，`CANCELED` 取消。
- 提交阶段就被上游判 `FAILED`（额度不足、模型不可用、提示词超长等）时，网关直接把该次任务创建标记为失败并带上上游原始错误，不会返回一个永远完成不了的 `task_id`。
- 视频（`/v1/videos/generations`）与音频（`/v1/audios/generations`）协议结构相同，但网关任务处理目前只实现了 `image` 类型，等任务层支持后在本插件内补齐即可。
- 上游路径变更时可在 upstream 的 `config` 覆盖 `create_url`、`poll_url`，或 `create_path`、`poll_path`；`poll_url`/`poll_path` 支持 `{task_id}` 占位符，`task_type` 可覆盖 `X-ModelScope-Task-Type` 请求头。

## 异常邮件告警

网关对接 [Teaven Email](https://email.chenyande.com) 在异常时发送邮件提醒。配置以下三个环境变量即可启用：

| 变量 | 作用 | 默认值 |
| --- | --- | --- |
| `ALERT_EMAIL_TO` | 告警收件人邮箱 | 未配置则不发告警 |
| `TEAVEN_EMAIL_API_KEY` | Teaven Email 的 API Key（需 `SEND_MAIL` 权限） | 未配置则不发告警 |
| `TEAVEN_EMAIL_BASE_URL` | Teaven Email 服务入口 | `https://email.chenyande.com` |

触发范围：

- **HTTP 5xx 异常**：请求处理过程中抛出 5xx 错误（内部错误、上游错误、Provider 不可用）时发送。4xx 业务错误不告警。同一 `方法+路径` 在 7 分钟窗口内只告一次。
- **队列处理异常**：Queue Consumer 处理任务时发生未捕获异常。同一 key 在 7 分钟窗口内只告一次。
- **任务终态失败/过期**：异步任务进入 `failed` 或 `expired` 终态时发送。同一任务 ID 只告一次。

去重窗口为 7 分钟，避免异常风暴刷爆邮箱。告警发送失败只写日志，不影响主流程。未配置 `ALERT_EMAIL_TO` 或 `TEAVEN_EMAIL_API_KEY` 时，所有告警静默跳过。
