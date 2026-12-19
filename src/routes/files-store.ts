/**
 * Files API 的元数据存储。
 *
 * 存储链与异步任务一致：AI_GATEWAY_KV → 内存（本地开发）。
 * 生产 celld 形态下 KV 由 kv-pg 适配到 PostgreSQL kv_store 表，天然持久化。
 * 文件字节本身存放在 FILES（R2）对象存储。
 */
import type { Env, GatewayFile } from "../types";

const FILE_PREFIX = "gateway:file:";
const FILE_TTL_SECONDS = 30 * 24 * 60 * 60;

const MEMORY_FILES = new Map<string, GatewayFile>();

export async function saveFile(env: Env, file: GatewayFile): Promise<void> {
  if (env.AI_GATEWAY_KV) {
    await env.AI_GATEWAY_KV.put(fileKey(file.id), JSON.stringify(file), {
      expirationTtl: FILE_TTL_SECONDS
    });
  }
  MEMORY_FILES.set(file.id, file);
}

export async function getFile(env: Env, fileId: string): Promise<GatewayFile | undefined> {
  if (env.AI_GATEWAY_KV) {
    const stored = await env.AI_GATEWAY_KV.get(fileKey(fileId), "json");
    if (stored && typeof stored === "object") {
      return stored as GatewayFile;
    }
  }
  return MEMORY_FILES.get(fileId);
}

export async function listFiles(env: Env, organizationId: string, limit: number): Promise<GatewayFile[]> {
  if (env.AI_GATEWAY_KV) {
    const listed = await env.AI_GATEWAY_KV.list({ prefix: FILE_PREFIX, limit: limit + 1 });
    const records: GatewayFile[] = [];
    for (const key of listed.keys) {
      const stored = await env.AI_GATEWAY_KV.get(key.name, "json");
      if (stored && typeof stored === "object") {
        const record = stored as GatewayFile;
        if (record.organization_id === organizationId) {
          records.push(record);
        }
      }
    }
    records.sort((left, right) => left.created_at.localeCompare(right.created_at));
    return records.slice(0, limit);
  }

  return [...MEMORY_FILES.values()]
    .filter((file) => file.organization_id === organizationId)
    .sort((left, right) => left.created_at.localeCompare(right.created_at))
    .slice(0, limit);
}

export async function deleteFile(env: Env, fileId: string): Promise<GatewayFile | undefined> {
  const file = await getFile(env, fileId);
  if (!file) {
    return undefined;
  }
  if (env.AI_GATEWAY_KV) {
    await env.AI_GATEWAY_KV.delete(fileKey(fileId));
  }
  MEMORY_FILES.delete(fileId);
  return file;
}

function fileKey(fileId: string): string {
  return `${FILE_PREFIX}${fileId}`;
}
