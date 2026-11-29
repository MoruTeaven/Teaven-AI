import { loadSiteSettings } from "../admin/store";
import type { AsyncTaskOutputItem, Env } from "../types";
import { isSafeMediaUrl } from "./url-safety";
import {
  STORED_FILE_ROUTE_PREFIX,
  buildStoredFileUrl,
  normalizeStoredObjectKey
} from "./url-safety";

// 这些工具集中定义在 url-safety.ts，保留导出以兼容现有引用。
export { STORED_FILE_ROUTE_PREFIX, buildStoredFileUrl, normalizeStoredObjectKey } from "./url-safety";

export async function publicTaskOutput(
  output: AsyncTaskOutputItem[] | undefined,
  env: Env,
  requestUrl?: string
): Promise<AsyncTaskOutputItem[] | undefined> {
  if (!output) {
    return output;
  }

  const settings = await loadSiteSettings(env);
  const effectiveBaseUrl = settings.files_public_base_url || env.FILES_PUBLIC_BASE_URL;

  return output.map((item) => {
    if ((item.source !== "r2" && item.stored !== true) || typeof item.url !== "string") {
      // 上游直出的 url 未经过重建，在这里统一做协议收敛。
      if (typeof item.url === "string" && !isSafeMediaUrl(item.url)) {
        return { ...item, url: undefined };
      }
      return item;
    }

    const objectKey = normalizeStoredObjectKey(item.url, effectiveBaseUrl, requestUrl);
    if (!objectKey) {
      // 无法识别为存储对象，且协议不安全 → 去掉 url，避免渲染成 file:// 链接。
      if (!isSafeMediaUrl(item.url)) {
        return { ...item, url: undefined };
      }
      return item;
    }

    return {
      ...item,
      url: buildStoredFileUrl(objectKey, requestUrl ? undefined : effectiveBaseUrl, requestUrl)
    };
  });
}
