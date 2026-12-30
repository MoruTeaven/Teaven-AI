/**
 * OpenAI Images Edits / Variations：
 * - POST /v1/images/edits（图生图/局部重绘，multipart/form-data）
 * - POST /v1/images/variations（图像变体，multipart/form-data）
 */
import type { AuthContext, Env } from "../types";
import { invalidRequest } from "../http/errors";
import { readMultipartRequest } from "../utils/request";
import { runOpenAIPassthrough } from "./openai-passthrough";

const IMAGE_KEYS = new Set(["image", "mask"]);

function parsePositiveInteger(value: unknown, name: string, max = 10): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw invalidRequest(`${name} must be an integer between 1 and ${max}`, name);
  }
  return parsed;
}

export async function handleImageEdits(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const multipart = await readMultipartRequest(request);
  const model = multipart.fields.model;
  if (!model) {
    throw invalidRequest("model is required", "model");
  }
  const prompt = multipart.fields.prompt;
  if (!prompt) {
    throw invalidRequest("prompt is required", "prompt");
  }
  const imageFile = multipart.files.image;
  if (!imageFile) {
    throw invalidRequest("image is required", "image");
  }
  const maskFile = multipart.files.mask;
  const n = parsePositiveInteger(multipart.fields.n, "n");
  const size = multipart.fields.size;
  if (size !== undefined && typeof size !== "string") {
    throw invalidRequest("size must be a string like 1024x1024", "size");
  }

  const body: Record<string, unknown> = { model, prompt };
  if (n !== undefined) body.n = n;
  if (size !== undefined) body.size = size;

  const imageBlob: Blob = new Blob([imageFile.data], { type: imageFile.type });
  const maskBlob = maskFile ? new Blob([maskFile.data], { type: maskFile.type }) : undefined;

  return runOpenAIPassthrough(request, env, auth, requestId, body, {
    endpoint: "/v1/images/edits",
    modality: "image_generation",
    capability: "imageEdits",
    buildRequest: () => ({
      model: body.model,
      prompt: body.prompt,
      image: imageBlob,
      mask: maskBlob,
      n: body.n as number | undefined,
      size: body.size as string | undefined
    })
  });
}

export async function handleImageVariations(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const multipart = await readMultipartRequest(request);
  const model = multipart.fields.model;
  if (!model) {
    throw invalidRequest("model is required", "model");
  }
  const imageFile = multipart.files.image;
  if (!imageFile) {
    throw invalidRequest("image is required", "image");
  }
  const n = parsePositiveInteger(multipart.fields.n, "n");
  const size = multipart.fields.size;
  if (size !== undefined && typeof size !== "string") {
    throw invalidRequest("size must be a string like 1024x1024", "size");
  }

  const body: Record<string, unknown> = { model };
  if (n !== undefined) body.n = n;
  if (size !== undefined) body.size = size;

  const imageBlob = imageFile;

  return runOpenAIPassthrough(request, env, auth, requestId, body, {
    endpoint: "/v1/images/variations",
    modality: "image_generation",
    capability: "imageVariations",
    buildRequest: () => ({
      model: body.model,
      image: imageBlob,
      n: body.n as number | undefined,
      size: body.size as string | undefined
    })
  });
}
