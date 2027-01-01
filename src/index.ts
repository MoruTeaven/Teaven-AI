import { authenticate } from "./auth/api-key";
import { errorResponse, emptyResponse, jsonResponse, withCors } from "./http/response";
import { invalidRequest, notFound, toApiError } from "./http/errors";
import { sendAlert } from "./alerts/notify";
import { handleAdminRequest } from "./routes/admin";
import { handleAccountRequest } from "./routes/account";
import { handleAudioSpeech, handleAudioTranscriptions, handleAudioTranslations } from "./routes/audio";
import { handleChatCompletions } from "./routes/chat-completions";
import { handleEmbeddings } from "./routes/embeddings";
import { handleGetFile } from "./routes/files";
import { handleDeleteFile, handleGetFileContent, handleGetFileMetadata, handleListFiles, handleUploadFile } from "./routes/files-api";
import { handleImageGenerations } from "./routes/image-generations";
import { handleAsyncImageGenerations } from "./routes/async-image-generations";
import { handleImageEdits, handleImageVariations } from "./routes/image-edits";
import { handleMusicGeneration } from "./routes/music";
import { handleDecisions, handleSystemOne } from "./routes/decisions";
import { handleListAggregationGroups, handleListModels } from "./routes/models";
import { handleOcr } from "./routes/ocr";
import { handleCancelTask, handleCreateTask, handleGetTask, handleListTasks } from "./routes/tasks";
import { handleTranslate } from "./routes/translate";
import { handleCreateVideo, handleDeleteVideo, handleGetVideo, handleGetVideoContent } from "./routes/videos";
import { processTask } from "./tasks/processor";
import type { Env } from "./types";
import type { AsyncTaskQueueMessage } from "./types";
import { createId } from "./utils/ids";

export default {
  // ── HTTP 请求入口 ──
  async fetch(request: Request, env: Env): Promise<Response> {
    const requestId = createId("req");

    try {
      if (request.method === "OPTIONS") {
        return emptyResponse({ status: 204 }, request);
      }

      const response = await routeRequest(request, env, requestId);
      return withCors(response, request);
    } catch (error) {
      const errUrl = new URL(request.url);
      console.error(`[${requestId}] ${request.method} ${errUrl.pathname}:`, error);
      // 仅对 5xx 服务端异常发告警（4xx 是业务错误，不告警）
      if (toApiError(error).status >= 500) {
        const alertKey = `http:${request.method}:${errUrl.pathname}`;
        void sendAlert(
          env,
          alertKey,
          `[Teaven AI] ${request.method} ${errUrl.pathname} 异常`,
          `请求 ID: ${requestId}\n方法: ${request.method}\n路径: ${errUrl.pathname}\n状态: ${toApiError(error).status}\n错误: ${error instanceof Error ? error.stack || error.message : String(error)}`
        );
      }
      return errorResponse(error, requestId, request);
    }
  },

  // ── Queue Consumer 入口 ──
  async queue(batch: MessageBatch<AsyncTaskQueueMessage>, env: Env): Promise<void> {
    await Promise.all(batch.messages.map(async (message) => {
      try {
        await processTask(env, message.body.task_id);
        message.ack();
      } catch (err) {
        console.error(`[consumer] unhandled error for task ${message.body.task_id}:`, err);
        void sendAlert(
          env,
          "queue:unhandled",
          `[Teaven AI] 队列处理异常 task ${message.body.task_id}`,
          `任务 ID: ${message.body.task_id}\n错误: ${err instanceof Error ? err.stack || err.message : String(err)}`
        );
        message.retry();
      }
    }));
  }
};

export async function routeRequest(request: Request, env: Env, requestId: string): Promise<Response> {
  const url = new URL(request.url);
  const pathname = normalizePath(url.pathname);

  if (request.method === "GET" && pathname === "/") {
    return jsonResponse(
      {
        name: "Teaven AI Gateway",
        version: "0.1.0",
        status: "running",
        endpoints: {
          health: "/health",
          admin: "/admin",
          account: "/account",
          models: "/v1/models",
          aggregation_groups: "/v1/aggregation-groups",
          chat_completions: "/v1/chat/completions",
          embeddings: "/v1/embeddings",
          image_generations: "/v1/images/generations",
          image_edits: "/v1/images/edits",
          image_variations: "/v1/images/variations",
          async_image_generations: "/v1/async/images/generations",
          audio_transcriptions: "/v1/audio/transcriptions",
          audio_translations: "/v1/audio/translations",
          audio_speech: "/v1/audio/speech",
          translate: "/v1/translate",
          decisions: "/v1/decisions",
          systemone: "/v1/systemone",
          ocr: "/v1/ocr",
          music: "/v1/music",
          videos: "/v1/videos",
          tasks: "/v1/tasks",
          files: "/v1/files"
        }
      },
      {
        headers: {
          "X-Request-Id": requestId
        }
      }
    );
  }

  if (request.method === "GET" && pathname === "/health") {
    return jsonResponse(
      {
        status: "ok",
        request_id: requestId
      },
      {
        headers: {
          "X-Request-Id": requestId
        }
      }
    );
  }

  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    return handleAdminRequest(request, env, requestId, pathname);
  }

  if (pathname === "/account" || pathname.startsWith("/account/")) {
    return handleAccountRequest(request, env, requestId, pathname);
  }

  if (!pathname.startsWith("/v1/")) {
    throw notFound("Endpoint not found");
  }

  const auth = await authenticate(request, env);

  if (request.method === "GET" && pathname === "/v1/models") {
    return handleListModels(request, env, auth, requestId);
  }

  if (request.method === "GET" && pathname === "/v1/aggregation-groups") {
    return handleListAggregationGroups(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/chat/completions") {
    return handleChatCompletions(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/embeddings") {
    return handleEmbeddings(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/images/generations") {
    return handleImageGenerations(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/images/edits") {
    return handleImageEdits(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/images/variations") {
    return handleImageVariations(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/async/images/generations") {
    return handleAsyncImageGenerations(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/audio/transcriptions") {
    return handleAudioTranscriptions(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/audio/translations") {
    return handleAudioTranslations(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/audio/speech") {
    return handleAudioSpeech(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/translate") {
    return handleTranslate(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/decisions") {
    return handleDecisions(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/systemone") {
    return handleSystemOne(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/ocr") {
    return handleOcr(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/music") {
    return handleMusicGeneration(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/videos") {
    return handleCreateVideo(request, env, auth, requestId);
  }

  const videoContentMatch = pathname.match(/^\/v1\/videos\/([^/]+)\/content$/);
  if (request.method === "GET" && videoContentMatch) {
    return handleGetVideoContent(videoContentMatch[1], env, auth, requestId, request.signal);
  }

  const videoMatch = pathname.match(/^\/v1\/videos\/([^/]+)$/);
  if (videoMatch) {
    if (request.method === "GET") {
      return handleGetVideo(videoMatch[1], env, auth, requestId);
    }
    if (request.method === "DELETE") {
      return handleDeleteVideo(videoMatch[1], env, auth, requestId);
    }
  }

  if (request.method === "POST" && pathname === "/v1/tasks") {
    return handleCreateTask(request, env, auth, requestId);
  }

  // Files API：先匹配 /{id}/content 与 /{id}（新 API），再回退到任务输出 key 下载
  const fileContentMatch = pathname.match(/^\/v1\/files\/([^/]+)\/content$/);
  if (request.method === "GET" && fileContentMatch) {
    return handleGetFileContent(fileContentMatch[1], env, auth, requestId, request.url);
  }

  const fileIdMatch = pathname.match(/^\/v1\/files\/([A-Za-z0-9_-]+)$/);
  if (fileIdMatch) {
    const fileId = fileIdMatch[1];
    if (request.method === "GET") {
      return handleGetFileMetadata(fileId, env, auth, requestId);
    }
    if (request.method === "DELETE") {
      return handleDeleteFile(fileId, env, auth, requestId);
    }
  }

  if (request.method === "GET" && pathname === "/v1/files") {
    return handleListFiles(request, env, auth, requestId);
  }

  if (request.method === "POST" && pathname === "/v1/files") {
    return handleUploadFile(request, env, auth, requestId);
  }

  const fileMatch = pathname.match(/^\/v1\/files\/(.+)$/);
  if (request.method === "GET" && fileMatch) {
    return handleGetFile(fileMatch[1], env, auth, requestId, request.url);
  }

  if (request.method === "GET" && pathname === "/v1/tasks") {
    return handleListTasks(request, env, auth, requestId);
  }

  const taskMatch = pathname.match(/^\/v1\/tasks\/([^/]+)(?:\/(cancel))?$/);
  if (taskMatch) {
    const taskId = taskMatch[1];
    const action = taskMatch[2];

    if (request.method === "GET" && !action) {
      return handleGetTask(taskId, env, auth, requestId, request.url);
    }

    if (request.method === "POST" && action === "cancel") {
      return handleCancelTask(taskId, env, auth, requestId, request.url);
    }

    throw invalidRequest("Method not allowed for task endpoint");
  }

  throw notFound("Endpoint not found");
}

function normalizePath(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return pathname.slice(0, -1);
  }
  return pathname;
}
