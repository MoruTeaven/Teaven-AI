/**
 * OpenAI Audio 三接口：
 * - POST /v1/audio/transcriptions（Whisper STT，multipart/form-data）
 * - POST /v1/audio/translations（翻译，multipart/form-data）
 * - POST /v1/audio/speech（TTS，JSON，返回音频二进制）
 */
import type { AuthContext, Env, AudioSpeechRequest, AudioTranscriptionRequest } from "../types";
import { invalidRequest } from "../http/errors";
import { readMultipartRequest, type MultipartFile } from "../utils/request";
import { runOpenAIPassthrough } from "./openai-passthrough";

const AUDIO_MIME_TYPES = new Set(["audio/mpeg", "audio/mp3", "audio/wav", "audio/webm", "audio/ogg", "audio/aac", "audio/flac", "audio/mp4", "audio/x-m4a"]);

function parseAudioResponseFormat(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value !== "string") {
    throw invalidRequest("response_format must be a string", "response_format");
  }
  return value;
}

export async function handleAudioTranscriptions(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  return handleAudioMultipart(request, env, auth, requestId, "audioTranscriptions", "/v1/audio/transcriptions");
}

export async function handleAudioTranslations(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  return handleAudioMultipart(request, env, auth, requestId, "audioTranslations", "/v1/audio/translations");
}

async function handleAudioMultipart(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string,
  capability: "audioTranscriptions" | "audioTranslations",
  endpoint: string
): Promise<Response> {
  const multipart = await readMultipartRequest(request);
  const model = multipart.fields.model;
  if (!model) {
    throw invalidRequest("model is required", "model");
  }

  const audioFile = multipart.files.file;
  if (!audioFile) {
    throw invalidRequest("file is required", "file");
  }
  if (!AUDIO_MIME_TYPES.has(audioFile.type) && audioFile.type !== "application/octet-stream") {
    throw invalidRequest(`Unsupported audio type: ${audioFile.type}`, "file");
  }

  const language = multipart.fields.language;
  if (language !== undefined && typeof language !== "string") {
    throw invalidRequest("language must be a string", "language");
  }

  const responseFormat = parseAudioResponseFormat(multipart.fields.response_format);
  const prompt = multipart.fields.prompt;
  if (prompt !== undefined && typeof prompt !== "string") {
    throw invalidRequest("prompt must be a string", "prompt");
  }

  const body: Record<string, unknown> = { model };
  if (language !== undefined) body.language = language;
  if (responseFormat !== undefined) body.response_format = responseFormat;
  if (prompt !== undefined) body.prompt = prompt;

  // buildRequest 闭包捕获解析出的音频 Blob
  const audioBlob: Blob = new Blob([audioFile.data], { type: audioFile.type });
  const filename = (multipart.fields.filename as string | undefined) || undefined;

  return runOpenAIPassthrough(request, env, auth, requestId, body, {
    endpoint,
    modality: capability === "audioTranscriptions" ? "asr" : ["asr", "translation"],
    capability,
    buildRequest: () => ({
      model: body.model,
      file: audioBlob,
      filename,
      language: body.language as string | undefined,
      prompt: body.prompt as string | undefined,
      response_format: body.response_format as string | undefined
    } as AudioTranscriptionRequest)
  });
}

export async function handleAudioSpeech(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalidRequest("Request body must be a JSON object");
  }
  const record = body as Record<string, unknown>;

  const input = record.input;
  if (typeof input !== "string" || input.trim() === "") {
    throw invalidRequest("input is required and must be a non-empty string", "input");
  }

  const voice = record.voice;
  if (typeof voice !== "string" || voice.trim() === "") {
    throw invalidRequest("voice is required and must be a non-empty string", "voice");
  }

  if (record.response_format !== undefined && typeof record.response_format !== "string") {
    throw invalidRequest("response_format must be a string", "response_format");
  }

  if (record.speed !== undefined && (typeof record.speed !== "number" || record.speed < 0.25 || record.speed > 4)) {
    throw invalidRequest("speed must be a number between 0.25 and 4", "speed");
  }

  return runOpenAIPassthrough(request, env, auth, requestId, record, {
    endpoint: "/v1/audio/speech",
    modality: "tts",
    capability: "audioSpeech",
    buildRequest: (body) => {
      const providerParams = body.provider_params;
      const request_ = body as AudioSpeechRequest;
      return {
        ...(providerParams && typeof providerParams === "object" && !Array.isArray(providerParams)
          ? providerParams as Record<string, unknown>
          : {}),
        ...request_
      };
    }
  });
}
