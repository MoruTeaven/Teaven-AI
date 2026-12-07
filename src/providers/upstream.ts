/**
 * Provider 适配层公用工具：URL 拼接与上游错误归一。
 *
 * 上游错误形态各不相同（OpenAI 的 `{error:{message}}`、魔搭的 `{code,message}`、
 * Cloudflare 的 `{errors:[...]}`），这里统一抽取成 `{code, message}`，
 * 各 Provider 只负责给出一句兜底文案。
 */
import { upstreamError } from "../http/errors";

export interface UpstreamErrorSummary {
  code?: string;
  message?: string;
  /** 上游原始响应体（截断），用于任务事件排查 */
  raw_body?: string;
}

export function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export async function mapUpstreamError(response: Response, fallbackMessage?: string): Promise<Error> {
  const summary = await readUpstreamError(response, fallbackMessage || `Upstream provider returned ${response.status}`);
  const status = response.status >= 400 && response.status < 500 ? response.status : 502;
  return upstreamError(summary.message || `Upstream provider returned ${response.status}`, status, summary.code || "upstream_error");
}

/**
 * 读取上游错误响应，保留原始响应体片段供任务事件记录。
 * 调用方可在拿到 code/message 后自行决定任务状态映射。
 */
export async function readUpstreamError(response: Response, fallbackMessage: string): Promise<UpstreamErrorSummary> {
  const rawBody = await response.text().catch(() => "");
  if (!rawBody) {
    return { message: fallbackMessage };
  }

  const truncated = truncate(rawBody, 1000);
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    const fields = extractErrorFields(parsed);
    return {
      code: fields.code,
      message: fields.message || truncated,
      raw_body: truncated
    };
  } catch {
    return { message: truncated, raw_body: truncated };
  }
}

function extractErrorFields(body: unknown): { code?: string; message?: string } {
  if (!body || typeof body !== "object") {
    return typeof body === "string" ? { message: body } : {};
  }

  const record = body as Record<string, unknown>;
  const result: { code?: string; message?: string } = {};

  const error = record.error;
  if (typeof error === "string") {
    result.message = error;
  } else if (isRecord(error)) {
    result.message = stringValue(error.message) || stringValue(error.error);
    result.code = stringValue(error.code);
  }

  const errors = record.errors;
  if (!result.message) {
    if (Array.isArray(errors)) {
      const first = errors[0];
      if (isRecord(first)) {
        result.message = stringValue(first.message);
        if (!result.code) result.code = stringValue(first.code);
      } else {
        result.message = stringValue(first);
      }
    } else if (isRecord(errors)) {
      result.message = stringValue(errors.message);
      if (!result.code) result.code = stringValue(errors.code);
    } else {
      result.message = stringValue(errors);
    }
  }

  if (!result.message) {
    result.message = stringValue(record.message) || stringValue(record.detail) || stringValue(record.msg);
  }
  if (!result.code) {
    result.code = stringValue(record.code);
  }

  return result;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function truncate(value: string, maxLength: number): string {
  if (!value) return "";
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}...`;
}