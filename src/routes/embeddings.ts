/**
 * POST /v1/embeddings — OpenAI Embeddings 契约。
 *
 * 请求：{ model, input: string | string[], dimensions?, encoding_format?, user? }
 * 响应：{ object: "list", data: [{ object: "embedding", index, embedding }], model, usage }
 */
import type { AuthContext, Env } from "../types";
import { invalidRequest } from "../http/errors";
import { runOpenAIPassthrough } from "./openai-passthrough";

export async function handleEmbeddings(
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
  if (typeof input !== "string" && !Array.isArray(input)) {
    throw invalidRequest("input must be a string or an array of strings", "input");
  }
  if (Array.isArray(input)) {
    if (input.length === 0) {
      throw invalidRequest("input must not be empty", "input");
    }
    if (input.length > 2048) {
      throw invalidRequest("input must contain at most 2048 items", "input");
    }
    if (!input.every((item) => typeof item === "string")) {
      throw invalidRequest("input must contain only strings", "input");
    }
  }

  if (record.dimensions !== undefined && (typeof record.dimensions !== "number" || !Number.isInteger(record.dimensions) || record.dimensions < 1)) {
    throw invalidRequest("dimensions must be a positive integer", "dimensions");
  }

  if (record.encoding_format !== undefined && !["float", "base64"].includes(record.encoding_format as string)) {
    throw invalidRequest('encoding_format must be "float" or "base64"', "encoding_format");
  }

  return runOpenAIPassthrough(request, env, auth, requestId, record, {
    endpoint: "/v1/embeddings",
    modality: "embedding",
    capability: "embeddings",
    buildRequest: (body) => {
      const providerParams = body.provider_params;
      return {
        ...(providerParams && typeof providerParams === "object" && !Array.isArray(providerParams)
          ? providerParams as Record<string, unknown>
          : {}),
        ...body
      };
    }
  });
}
