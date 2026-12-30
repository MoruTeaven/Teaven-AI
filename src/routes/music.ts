/**
 * 音乐生成：POST /v1/music。
 * 请求字段兼容 ElevenLabs Music API `POST /v1/music`（compose），响应为音频二进制。
 */
import { invalidRequest } from "../http/errors";
import type { AuthContext, Env, MusicGenerationRequest } from "../types";
import { readJsonObject, requireString } from "../utils/request";
import { runOpenAIPassthrough } from "./openai-passthrough";

export async function handleMusicGeneration(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const body = await readJsonObject(request);
  const model = requireString(body.model, "model");

  const hasPrompt = typeof body.prompt === "string" && body.prompt.trim().length > 0;
  const hasPlan = body.composition_plan && typeof body.composition_plan === "object" && !Array.isArray(body.composition_plan);
  if (!hasPrompt && !hasPlan) {
    throw invalidRequest("prompt or composition_plan is required", "prompt");
  }
  if (body.prompt !== undefined && typeof body.prompt !== "string") {
    throw invalidRequest("prompt must be a string", "prompt");
  }
  if (body.music_length_ms !== undefined) {
    if (typeof body.music_length_ms !== "number" || !Number.isInteger(body.music_length_ms) || body.music_length_ms < 10000 || body.music_length_ms > 300000) {
      throw invalidRequest("music_length_ms must be an integer between 10000 and 300000", "music_length_ms");
    }
  }
  if (body.force_instrumental !== undefined && typeof body.force_instrumental !== "boolean") {
    throw invalidRequest("force_instrumental must be a boolean", "force_instrumental");
  }

  return runOpenAIPassthrough(request, env, auth, requestId, body, {
    endpoint: "/v1/music",
    modality: "music_generation",
    capability: "musicGenerations",
    buildRequest: (requestBody) => {
      const providerParams = requestBody.provider_params;
      const { model: _model, provider_params: _providerParams, ...rest } = requestBody as MusicGenerationRequest;
      return {
        model,
        ...(providerParams && typeof providerParams === "object" && !Array.isArray(providerParams)
          ? providerParams as Record<string, unknown>
          : {}),
        ...rest
      } as MusicGenerationRequest;
    }
  });
}
