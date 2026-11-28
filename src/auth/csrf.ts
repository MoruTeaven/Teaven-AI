import { permissionDenied } from "../http/errors";

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * 校验非安全请求的来源，防止 CSRF。
 *
 * 生产链路是 EdgeOne → nginx → Node：TLS 在边缘终止，nginx 把 Host 原样透传
 * （model.chenyande.com），但 Node 重建出的 request.url 是 http://，而浏览器
 * 实际访问的是 https://。若按「完整 origin（scheme + host + port）」严格比较，
 * 管理后台/用户中心的所有写操作都会被误判为跨站请求并返回 403。
 *
 * 比较规则：
 * - 主机名必须一致（防 CSRF 的关键：攻击者站点在另一个域名）；
 * - 显式写出的端口必须一致；两侧都是默认端口时忽略 http/https 差异（代理终止 TLS）；
 * - Sec-Fetch-Site 由浏览器附带、JS 无法伪造，作为额外强校验。
 */
export function enforceSameOriginForUnsafeRequest(request: Request): void {
  if (!UNSAFE_METHODS.has(request.method.toUpperCase())) {
    return;
  }

  const origin = request.headers.get("Origin");
  if (origin && !isSameSiteOrigin(origin, new URL(request.url).origin)) {
    throw permissionDenied("Cross-origin requests are not allowed");
  }

  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw permissionDenied("Cross-origin requests are not allowed");
  }
}

function isSameSiteOrigin(origin: string, requestOrigin: string): boolean {
  let originUrl: URL;
  let requestUrl: URL;
  try {
    originUrl = new URL(origin);
    requestUrl = new URL(requestOrigin);
  } catch {
    return false;
  }

  if (originUrl.hostname.toLowerCase() !== requestUrl.hostname.toLowerCase()) {
    return false;
  }

  // 任一侧显式写了端口时按协议补全默认端口后比较；两侧都没写端口
  // （https 默认 443 / http 默认 80）视为反向代理终止 TLS 的情况，放行。
  if (originUrl.port || requestUrl.port) {
    if (effectivePort(originUrl) !== effectivePort(requestUrl)) {
      return false;
    }
  }
  return true;
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}
