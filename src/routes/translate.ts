/**
 * 文本翻译：POST /v1/translate。
 * 请求/响应字段兼容 DeepL API v2；网关统一入口为 `/v1/translate`；`model` 为网关扩展字段，
 * 省略时使用第一个启用的 translation 模态模型。
 */
import { listModels, loadGatewayConfig } from "../config";
import { invalidRequest } from "../http/errors";
import type { AuthContext, Env, TranslationRequest } from "../types";
import { readJsonObject } from "../utils/request";
import { runOpenAIPassthrough } from "./openai-passthrough";

export async function handleTranslate(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const body = await readJsonObject(request);

  const text = body.text;
  if (typeof text === "string") {
    if (!text.trim()) {
      throw invalidRequest("text must not be empty", "text");
    }
  } else if (Array.isArray(text)) {
    if (text.length === 0) {
      throw invalidRequest("text must not be empty", "text");
    }
    if (text.length > 50) {
      throw invalidRequest("text must contain at most 50 items", "text");
    }
    if (!text.every((item) => typeof item === "string")) {
      throw invalidRequest("text must contain only strings", "text");
    }
  } else {
    throw invalidRequest("text must be a string or an array of strings", "text");
  }

  const targetLang = body.target_lang;
  if (typeof targetLang !== "string" || !targetLang.trim()) {
    throw invalidRequest("target_lang is required", "target_lang");
  }

  let modelName = typeof body.model === "string" && body.model.trim() ? body.model.trim() : "";
  if (!modelName) {
    const config = await loadGatewayConfig(env);
    const translationModel = listModels(config).find(
      (model) => model.modality === "translation" && model.status === "active"
    );
    if (!translationModel) {
      throw invalidRequest("model is required (no active translation model configured)", "model");
    }
    modelName = translationModel.alias;
  }

  return runOpenAIPassthrough(request, env, auth, requestId, { ...body, model: modelName }, {
    endpoint: "/v1/translate",
    modality: "translation",
    capability: "translate",
    buildRequest: (requestBody) => {
      const providerParams = requestBody.provider_params;
      const { model: _model, provider_params: _providerParams, ...rest } = requestBody as TranslationRequest;
      return {
        ...(providerParams && typeof providerParams === "object" && !Array.isArray(providerParams)
          ? providerParams as Record<string, unknown>
          : {}),
        ...rest
      } as TranslationRequest;
    }
  });
}
