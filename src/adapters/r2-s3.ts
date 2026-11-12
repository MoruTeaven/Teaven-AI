/**
 * R2 兼容层：Workers R2 的 get/put 用纯 fetch + SigV4（aws4fetch）实现。
 *
 * 为什么不用 @aws-sdk/client-s3：celld 的 Node 兼容是 Partial，
 * node:stream polyfill 缺 fromWeb/toWeb，aws-sdk 的 Node 流转换在 isolate 里
 * 必抛（lazyWebStreams(...).newStreamReadableFromReadableStream is not a function）。
 * aws4fetch 纯 fetch 实现，Workers 运行时原生可用——与爱生图 src/utils/s3-store.js 同一模式。
 *
 * - get(key) → { body: ReadableStream, writeHttpMetadata, httpEtag }
 * - put(key, body, { httpMetadata: { contentType } })
 */
import { AwsClient } from "aws4fetch";

export interface R2S3Config {
  endpoint: string;
  bucket: string;
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
}

function encodeKey(key: string): string {
  return String(key)
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function createR2S3(config: R2S3Config) {
  const base = config.endpoint.replace(/\/$/, "");
  const client = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    region: config.region || "auto",
    service: "s3",
  });

  return {
    async get(key: string) {
      const url = `${base}/${config.bucket}/${encodeKey(key)}`;
      const res = await client.fetch(url, { method: "GET" });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`S3 get failed: HTTP ${res.status}`);
      const headers = res.headers;
      return {
        body: res.body,
        httpEtag: (headers.get("etag") ?? "").replace(/"/g, ""),
        writeHttpMetadata(out: Headers) {
          for (const name of ["content-type", "cache-control", "content-disposition", "content-length"]) {
            const value = headers.get(name);
            if (value) out.set(name, value);
          }
        },
      };
    },
    async put(
      key: string,
      value: ReadableStream | ArrayBuffer | Uint8Array | string,
      options?: { httpMetadata?: { contentType?: string } }
    ): Promise<void> {
      const url = `${base}/${config.bucket}/${encodeKey(key)}`;
      // celld 的 fetch 要求请求体流所有权归它自己（"body stream is not owned"），
      // 外部传入的 ReadableStream 先缓冲成字节再 PUT，图像对象 MB 级，内存可接受。
      if (value && typeof (value as ReadableStream).getReader === "function") {
        value = new Uint8Array(await new Response(value as ReadableStream).arrayBuffer());
      }
      const res = await client.fetch(url, {
        method: "PUT",
        body: value as BodyInit,
        headers: { "Content-Type": options?.httpMetadata?.contentType || "application/octet-stream" },
        duplex: "half",
      } as RequestInit);
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`S3 put failed: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
    },
    async delete(key: string): Promise<void> {
      const url = `${base}/${config.bucket}/${encodeKey(key)}`;
      const res = await client.fetch(url, { method: "DELETE" });
      if (!res.ok && res.status !== 404) {
        const text = await res.text().catch(() => "");
        throw new Error(`S3 delete failed: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
    },
  };
}
