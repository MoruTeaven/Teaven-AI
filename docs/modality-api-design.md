# 模态 API 设计

本文件约定每种模型模态的对外接口。原则：**优先采用行业标准或事实标准，只有确实不存在标准时才设计网关自有契约**。所有接口默认使用网关 API Key：`Authorization: Bearer <API_KEY>`。

## 总览

| 模态 | 对外接口 | 标准来源 | 备注 |
| --- | --- | --- | --- |
| `llm` | `POST /v1/chat/completions` | OpenAI Chat Completions | 已有接口 |
| `decision` | `POST /v1/decisions`、`POST /v1/systemone` | OpenAI Decisions API / TypeSafe System One（Jev） | 两种契约都支持；返回类型化概率/选项/评分 |
| `embedding` | `POST /v1/embeddings` | OpenAI Embeddings | 已有接口 |
| `image_generation` | `POST /v1/images/generations`、`/v1/images/edits`、`/v1/images/variations` | OpenAI Images API | 异步扩展 `POST /v1/async/images/generations` 为网关自有 |
| `video_generation` | `POST /v1/videos`、`GET /v1/videos/{id}`、`GET /v1/videos/{id}/content`、`DELETE /v1/videos/{id}` | OpenAI Videos API / Azure OpenAI v1 视频契约 | 底层走统一异步任务，任务类型 `video` |
| `music_generation` | `POST /v1/music` | ElevenLabs Music API（compose） | 返回音频二进制 |
| `asr` | `POST /v1/audio/transcriptions` | OpenAI Audio Transcriptions | 已有接口 |
| `tts` | `POST /v1/audio/speech` | OpenAI Audio Speech | 已有接口 |
| `translation` | `POST /v1/translate` | DeepL API v2（请求/响应字段兼容） | 网关统一使用 `/v1` 前缀；`model` 为网关扩展字段 |
| `ocr` | `POST /v1/ocr` | Mistral OCR API `POST /v1/ocr` | 请求/响应字段兼容 Mistral |
| `file` | `/v1/files`（OpenAI Files API）+ `POST /v1/tasks`（`type: "file"`） | OpenAI Files API | 文件处理没有统一行业标准，处理任务复用网关统一异步任务契约 |

## 各模态契约

### LLM / Embedding / ASR / TTS / 图片生成

沿用 OpenAI 公开契约，不新增字段。模型解析统一使用请求体里的 `model` 字段；模型别名必须对应相应模态。

### 决策模型 `POST /v1/decisions`、`POST /v1/systemone`

决策模型不是文本生成模型：它针对输入回答一组类型化问题，返回概率、选项或评分。当前有两套事实标准，网关都支持：

1. **OpenAI Decisions API**：`POST /v1/decisions`，请求 `{ model, input, questions[] }`，问题类型 `predicate`（是/否概率）、`choice`（从选项中选择）、`score`（有序档位评分）；响应 `answers[]` 按问题顺序返回。
2. **TypeSafe System One（Jev）**：`POST /v1/systemone`，请求 `{ model, state, questions{} }`，问题类型 `noul`（是/否概率）、`choice`（选项概率分布）、`score`（档位评分）；响应 `answers{}` 按问题名返回。

OpenAI Decisions 请求示例：

```json
{
  "model": "decision-alias",
  "input": "客户要求退款",
  "questions": [
    { "type": "predicate", "name": "is_refund", "instructions": "是否要求退款？" },
    { "type": "choice", "name": "team", "instructions": "由哪个团队处理？", "choices": [{ "value": "billing" }, { "value": "technical" }] }
  ]
}
```

System One / Jev 请求示例：

```json
{
  "model": "decision-alias",
  "state": { "message": "I was charged twice." },
  "questions": {
    "is_urgent": { "type": "noul", "instructions": "Is this urgent?" },
    "tone": { "type": "choice", "instructions": "Customer tone?", "criteria": { "calm": null, "frustrated": null, "angry": null } }
  }
}
```

上游配置：

- TypeSafe / Jev：`plugin_id: "openai-compatible"`，`base_url: "https://api.typesafe.ai/v1"`，适配器转发到 `/systemone`。
- OpenRouter：`plugin_id: "openai-compatible"`，`base_url: "https://openrouter.ai/api/v1"`，转发到 `/systemone` 或 `/decisions`。
- 其他兼容 OpenAI Decisions API 的上游：转发到 `/decisions`。

### 翻译 `POST /v1/translate`

请求字段兼容 [DeepL API v2](https://developers.deepl.com/api-reference/translate/request-translation)（仅字段兼容；网关统一入口为 `POST /v1/translate`）：

```json
{
  "model": "translation-alias",
  "text": ["Hello"],
  "target_lang": "ZH",
  "source_lang": "EN"
}
```

- `text`：字符串或字符串数组（最多 50 项）。
- `target_lang`：必填，目标语言。
- `model`：可选；省略时使用第一个启用的 `translation` 模态模型。
- 其余 DeepL 参数（`context`、`formality`、`tag_handling`、`split_sentences`、`preserve_formatting` 等）原样透传。
- 响应：

```json
{
  "translations": [
    { "detected_source_language": "EN", "text": "你好" }
  ],
  "model": "translation-alias",
  "actual_model": "upstream/model"
}
```

网关在上游使用 DeepL 插件时，转发到上游 DeepL 原生 `POST {base_url}/v2/translate`（仅上游路径；网关对外仍为 `/v1/translate`），认证头为 `Authorization: DeepL-Auth-Key <key>`；使用 `openai-compatible` 插件时，默认转发到上游 `POST {base_url}/translate`，可用上游 `config.translate_path` 覆盖路径。

### OCR `POST /v1/ocr`

请求/响应兼容 [Mistral OCR API](https://docs.mistral.ai/api/endpoint/ocr)：

```json
{
  "model": "ocr-alias",
  "document": {
    "type": "document_url",
    "document_url": "https://example.com/doc.pdf"
  },
  "pages": [0],
  "include_image_base64": false
}
```

- `document.type` 支持 `document_url` 或 `image_url`。
- 响应返回 `pages[]`，每页包含 `index`、`markdown`、可选 `images` / `dimensions` / `header` / `footer`，并保留 `model`、`usage_info`、`document_annotation` 等字段。
- 上游为 Mistral 时使用 `openai-compatible` 插件并配置 `base_url: https://api.mistral.ai/v1`，适配器转发到 `POST {base_url}/ocr`。

### 音乐生成 `POST /v1/music`

请求字段兼容 [ElevenLabs Music API](https://elevenlabs.io/docs/api-reference/music/compose)：

```json
{
  "model": "music-alias",
  "prompt": "轻松的钢琴曲",
  "music_length_ms": 30000,
  "force_instrumental": true,
  "output_format": "mp3_44100_128"
}
```

- 支持 `prompt` 或 `composition_plan` 二选一。
- `music_length_ms` 为 10000–300000 的整数。
- 响应为音频二进制，保留上游 `Content-Type`。
- 上游为 ElevenLabs 时使用 `elevenlabs` 插件，认证头为 `xi-api-key`；其他兼容代理可使用 `openai-compatible` 插件，转发到 `POST {base_url}/music`。

### 视频生成 `/v1/videos`

字段与状态机兼容 OpenAI Videos API / Azure OpenAI v1 视频契约：

- `POST /v1/videos`：创建视频任务，返回 `object: "video"` 的任务对象（`id`、`status`、`progress`、`size`、`seconds`、`created_at` 等）。
- `GET /v1/videos/{id}`：查询任务状态。
- `GET /v1/videos/{id}/content`：任务完成后读取视频二进制。
- `DELETE /v1/videos/{id}`：删除/取消任务。

请求示例：

```json
{
  "model": "video-alias",
  "prompt": "海面日出，电影感镜头推进",
  "seconds": "4",
  "size": "1280x720"
}
```

也支持 `multipart/form-data`，字段 `model`、`prompt`、`seconds`、`size`、`input_reference`（文件会被转换为 data URI 存入任务输入）。

> 说明：OpenAI 已于 2026-09-24 关闭其托管的 Videos API 与 Sora 2 模型，且未提供一对一替代；但 Azure OpenAI v1 及主流聚合网关仍沿用同一套 Videos 契约，因此网关采用该契约作为事实标准。上游可使用实现该契约的 `openai-compatible` 上游（默认转发到 `{base_url}/videos`，轮询 `GET {base_url}/videos/{id}`，内容 `GET {base_url}/videos/{id}/content`）。

### 文件 `file`

文件上传与管理采用 [OpenAI Files API](https://platform.openai.com/docs/api-reference/files)：`POST /v1/files`、`GET /v1/files`、`GET /v1/files/{id}`、`GET /v1/files/{id}/content`、`DELETE /v1/files/{id}`。文件处理模型没有统一的行业标准，处理任务使用网关统一异步任务契约 `POST /v1/tasks`，`type` 为 `file`。

## Provider 适配器能力

`ProviderAdapter` 新增以下可选方法：

- `translate(request, context)`
- `ocr(request, context)`
- `musicGenerations(request, context)`
- `videoGenerations(request, context)`
- `videoContent(providerTaskId, taskRecord, context)`
- `pollTask(...)` 支持 `taskRecord.type === "video"`

内置插件支持情况：

| 插件 | 新增能力 |
| --- | --- |
| `openai-compatible` | `translate`、`ocr`、`musicGenerations`、`videoGenerations`、`pollTask(video)`、`videoContent` |
| `deepl` | `translate` |
| `elevenlabs` | `musicGenerations` |
