import type { AuthContext } from "../types";

/**
 * 解析任务输出是否转存到平台存储。
 *
 * 优先级（从高到低）：
 * 1. 请求显式传入的 store_output（true / false）；
 * 2. 其它会强制转存的参数或输出形态（由处理器在输出阶段决定，如上游只给 base64 / 二进制）；
 * 3. API Key 上的转存设置（最低优先级兜底）；
 * 4. 都没有时默认转存（true）。
 */
export function resolveStoreOutput(
  explicit: boolean | undefined,
  auth: Pick<AuthContext, "store_output">
): boolean {
  if (typeof explicit === "boolean") {
    return explicit;
  }
  if (typeof auth.store_output === "boolean") {
    return auth.store_output;
  }
  return true;
}
