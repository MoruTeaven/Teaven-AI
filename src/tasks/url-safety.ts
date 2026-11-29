/**
 * 任务输出 URL 的协议白名单与拼接工具。
 *
 * 背景：任务输出的 url 可能来自上游 Provider，或由 files_public_base_url 拼接。
 * 若其中包含 file:/javascript: 等协议，渲染到 <a href> / <img src> 时浏览器会拒绝加载
 * （"内容不可以加载或者链接至 file:///"）， javascript: 还会带来脚本执行风险。
 * 这里集中做协议收敛，服务端出口与前端渲染遵循同一套规则。
 */

export const STORED_FILE_ROUTE_PREFIX = "/v1/files/";

/**
 * 判断一个 URL 是否可安全渲染到 <a href> / <img src>。
 * 放行：http(s) 绝对地址、站内相对路径、data:image、blob:；
 * 拒绝：file:、javascript:、data:非图片、其它任意协议。
 */
export function isSafeMediaUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  // 站内相对路径（排除协议相对 //host，避免继承当前协议后被伪装）
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  if (/^data:image\//i.test(trimmed)) return true;
  if (/^blob:/i.test(trimmed)) return true;
  try {
    const protocol = new URL(trimmed).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** 判断一个值是否是可用于拼接文件地址的 http(s) 绝对地址。 */
export function isHttpBaseUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const protocol = new URL(value.trim()).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

export function buildStoredFileUrl(objectKey: string, filesPublicBaseUrl: string | undefined, requestUrl?: string): string {
  const normalizedKey = normalizeObjectKey(objectKey);
  // 配置成 file:// 等非 http(s) 协议时不得参与拼接
  const baseCandidate = normalizeBaseUrl(filesPublicBaseUrl);
  const publicBaseUrl = baseCandidate && isHttpBaseUrl(baseCandidate) ? baseCandidate : undefined;
  if (publicBaseUrl) {
    return joinUrl(publicBaseUrl, encodeObjectKey(normalizedKey));
  }

  const origin = requestUrl ? readOrigin(requestUrl) : undefined;
  if (origin) {
    return joinUrl(origin, `${STORED_FILE_ROUTE_PREFIX}${encodeObjectKey(normalizedKey)}`);
  }

  return normalizedKey;
}

export function normalizeStoredObjectKey(value: string, filesPublicBaseUrl: string | undefined, requestUrl?: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  const publicBaseUrl = normalizeBaseUrl(filesPublicBaseUrl);
  const keyFromPublicBase = readObjectKeyFromBaseUrl(trimmed, publicBaseUrl);
  if (keyFromPublicBase) {
    return keyFromPublicBase;
  }

  const origin = requestUrl ? readOrigin(requestUrl) : undefined;
  const proxyBaseUrl = origin ? joinUrl(origin, STORED_FILE_ROUTE_PREFIX) : undefined;
  const keyFromProxyUrl = readObjectKeyFromBaseUrl(trimmed, proxyBaseUrl);
  if (keyFromProxyUrl) {
    return keyFromProxyUrl;
  }

  if (isAbsoluteUrl(trimmed)) {
    return undefined;
  }

  return normalizeObjectKey(trimmed);
}

function normalizeObjectKey(value: string): string {
  return value.replace(/^\/+/, "");
}

function normalizeBaseUrl(value: string | undefined): string | undefined {
  if (!value || !value.trim()) {
    return undefined;
  }
  return value.trim().replace(/\/+$/, "");
}

function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

function encodeObjectKey(objectKey: string): string {
  return objectKey.split("/").map(encodeURIComponent).join("/");
}

function readOrigin(requestUrl: string): string | undefined {
  try {
    return new URL(requestUrl).origin;
  } catch {
    return undefined;
  }
}

function readObjectKeyFromBaseUrl(value: string, baseUrl: string | undefined): string | undefined {
  if (!baseUrl || !isAbsoluteUrl(value)) {
    return undefined;
  }

  try {
    const url = new URL(value);
    const base = new URL(baseUrl);
    const basePath = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;

    if (url.origin !== base.origin || !url.pathname.startsWith(basePath)) {
      return undefined;
    }

    return normalizeObjectKey(decodeURIComponent(url.pathname.slice(basePath.length)));
  } catch {
    return undefined;
  }
}

function isAbsoluteUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}
