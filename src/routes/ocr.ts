/**
 * OCR：POST /v1/ocr。
 * 请求/响应兼容 Mistral OCR API `POST /v1/ocr`。
 */
import { invalidRequest } from "../http/errors";
import type { AuthContext, Env, OcrDocumentSource, OcrRequest } from "../types";
import { readJsonObject, requireString } from "../utils/request";
import { runOpenAIPassthrough } from "./openai-passthrough";

export async function handleOcr(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const body = await readJsonObject(request);
  const model = requireString(body.model, "model");

  const document = body.document;
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw invalidRequest("document must be an object", "document");
  }
  const source = document as Record<string, unknown>;
  const type = source.type;
  if (type !== "document_url" && type !== "image_url") {
    throw invalidRequest('document.type must be "document_url" or "image_url"', "document");
  }
  const urlField = type === "document_url" ? "document_url" : "image_url";
  const url = source[urlField];
  if (typeof url !== "string" || !url.trim()) {
    throw invalidRequest(`document.${urlField} is required`, "document");
  }

  if (body.pages !== undefined) {
    if (!Array.isArray(body.pages) || body.pages.some((page) => typeof page !== "number" || !Number.isInteger(page) || page < 0)) {
      throw invalidRequest("pages must be an array of non-negative integers", "pages");
    }
  }
  if (body.include_image_base64 !== undefined && typeof body.include_image_base64 !== "boolean") {
    throw invalidRequest("include_image_base64 must be a boolean", "include_image_base64");
  }

  return runOpenAIPassthrough(request, env, auth, requestId, body, {
    endpoint: "/v1/ocr",
    modality: "ocr",
    capability: "ocr",
    buildRequest: (requestBody) => {
      const providerParams = requestBody.provider_params;
      const { model: _model, provider_params: _providerParams, ...rest } = requestBody as OcrRequest;
      return {
        model,
        ...(providerParams && typeof providerParams === "object" && !Array.isArray(providerParams)
          ? providerParams as Record<string, unknown>
          : {}),
        ...rest,
        document: {
          type,
          ...(type === "document_url" ? { document_url: url } : { image_url: url })
        } as OcrDocumentSource
      } as OcrRequest;
    }
  });
}
