/**
 * OpenAI Files API：
 * - POST /v1/files（上传，multipart/form-data）
 * - GET /v1/files（列表）
 * - GET /v1/files/{id}（元数据）
 * - GET /v1/files/{id}/content（下载）
 * - DELETE /v1/files/{id}（删除）
 *
 * 与既有的 GET /v1/files/{key}（任务输出下载）并存：/{id}/content 走新 API，
 * 其余单段路径仍按对象 key 下载任务输出。
 */
import type { AuthContext, Env, GatewayFile } from "../types";
import { invalidRequest, notFound } from "../http/errors";
import { jsonResponse } from "../http/response";
import { createId } from "../utils/ids";
import { readMultipartRequest } from "../utils/request";
import { deleteFile, getFile, listFiles, saveFile } from "./files-store";

const MAX_FILE_SIZE = 50 * 1024 * 1024;
const MAX_LIST_LIMIT = 100;

function publicFile(file: GatewayFile): Record<string, unknown> {
  return {
    id: file.id,
    object: "file",
    bytes: file.bytes,
    created_at: file.created_at,
    filename: file.filename,
    purpose: file.purpose
  };
}

export async function handleUploadFile(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const multipart = await readMultipartRequest(request);
  const file = multipart.files.file;
  if (!file) {
    throw invalidRequest("file is required", "file");
  }
  if (file.data.byteLength > MAX_FILE_SIZE) {
    throw invalidRequest(`File too large: ${Math.round(file.data.byteLength / 1024 / 1024)}MB (max ${Math.round(MAX_FILE_SIZE / 1024 / 1024)}MB)`, "file");
  }

  const purpose = (multipart.fields.purpose as string | undefined) || "user";
  const now = new Date().toISOString();
  const id = createId("file");
  const filename = file.name || "upload";
  const record: GatewayFile = {
    id,
    object: "file",
    organization_id: auth.organization_id,
    api_key_id: auth.api_key_id,
    filename,
    purpose,
    mime_type: file.type || "application/octet-stream",
    bytes: file.data.byteLength,
    storage_key: `files/${id}/${sanitizeFilename(filename)}`,
    created_at: now
  };

  if (!env.FILES) {
    throw notFound("File storage is not configured");
  }

  await env.FILES.put(record.storage_key, file.data, {
    httpMetadata: { contentType: record.mime_type }
  });
  await saveFile(env, record);

  return jsonResponse({ file: publicFile(record) }, {
    status: 201,
    headers: { "X-Request-Id": requestId }
  });
}

function recordPlaceholder(): string {
  return "";
}

export async function handleListFiles(
  request: Request,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const url = new URL(request.url);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "20", 10) || 20, 1), MAX_LIST_LIMIT);
  const files = await listFiles(env, auth.organization_id, limit);
  return jsonResponse({
    object: "list",
    data: files.map(publicFile)
  }, {
    headers: { "X-Request-Id": requestId }
  });
}

export async function handleGetFileMetadata(
  fileId: string,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const file = await requireOwnedFile(env, fileId, auth);
  return jsonResponse({ file: publicFile(file) }, {
    headers: { "X-Request-Id": requestId }
  });
}

export async function handleGetFileContent(
  fileId: string,
  env: Env,
  auth: AuthContext,
  requestId: string,
  requestUrl?: string
): Promise<Response> {
  const file = await requireOwnedFile(env, fileId, auth);
  if (!env.FILES) {
    throw notFound("File storage is not configured");
  }
  const object = await env.FILES.get(file.storage_key);
  if (!object) {
    throw notFound("File not found");
  }
  const headers = new Headers({
    "Cache-Control": "private, max-age=300",
    "X-Request-Id": requestId
  });
  object.writeHttpMetadata(headers);
  headers.set("ETag", object.httpEtag);
  return new Response(object.body, { headers });
}

export async function handleDeleteFile(
  fileId: string,
  env: Env,
  auth: AuthContext,
  requestId: string
): Promise<Response> {
  const file = await requireOwnedFile(env, fileId, auth);
  if (env.FILES) {
    await env.FILES.delete(file.storage_key);
  }
  await deleteFile(env, fileId);
  return jsonResponse({
    id: file.id,
    object: "file",
    deleted: true
  }, {
    headers: { "X-Request-Id": requestId }
  });
}

async function requireOwnedFile(env: Env, fileId: string, auth: AuthContext): Promise<GatewayFile> {
  const file = await getFile(env, fileId);
  if (!file || file.organization_id !== auth.organization_id) {
    throw notFound("File not found");
  }
  return file;
}

function sanitizeFilename(name: string): string {
  const cleaned = name.replace(/[^\w.\-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned : "file";
}
