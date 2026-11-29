/**
 * 任务输出 URL 协议白名单回归测试。
 *
 * 复现问题：任务输出 url / files_public_base_url 若为 file://，渲染到
 * <a href>/<img src> 会被浏览器拒绝并报「内容不可以加载或者链接至 file:///」。
 *
 * url-safety.ts 无外部依赖，但为与 csrf.test.ts 一致的跑法，先 esbuild 打包再跑：
 *   npx esbuild src/tasks/url-safety.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/url-safety.test.mjs
 *   node --test <tmp>/url-safety.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isSafeMediaUrl,
  isHttpBaseUrl,
  buildStoredFileUrl,
  normalizeStoredObjectKey
} from "./url-safety.ts";

test("isSafeMediaUrl 放行 http/https 绝对地址", () => {
  assert.equal(isSafeMediaUrl("https://example.com/a.png"), true);
  assert.equal(isSafeMediaUrl("http://example.com/a.png"), true);
});

test("isSafeMediaUrl 放行站内相对路径，拒绝协议相对 URL", () => {
  assert.equal(isSafeMediaUrl("/v1/files/task/1.png"), true);
  assert.equal(isSafeMediaUrl("//evil.example.com/a.png"), false);
});

test("isSafeMediaUrl 放行 data:image 与 blob:，拒绝其它 data:", () => {
  assert.equal(isSafeMediaUrl("data:image/png;base64,AAAA"), true);
  assert.equal(isSafeMediaUrl("blob:https://example.com/uuid"), true);
  assert.equal(isSafeMediaUrl("data:text/html,<script>alert(1)</script>"), false);
});

test("isSafeMediaUrl 拒绝 file:/javascript: 等危险协议（本次 bug 根因）", () => {
  assert.equal(isSafeMediaUrl("file:///etc/passwd"), false);
  assert.equal(isSafeMediaUrl("javascript:alert(1)"), false);
  assert.equal(isSafeMediaUrl("   file:///secret  "), false);
  assert.equal(isSafeMediaUrl(undefined), false);
});

test("isHttpBaseUrl 拒绝 file://，只放行 http(s)", () => {
  assert.equal(isHttpBaseUrl("https://pub-xxx.r2.dev"), true);
  assert.equal(isHttpBaseUrl("file:///mnt/data"), false);
  assert.equal(isHttpBaseUrl("javascript:alert(1)"), false);
  assert.equal(isHttpBaseUrl(""), false);
});

test("buildStoredFileUrl 不会用 file:// base 拼出 file:// 链接", () => {
  const url = buildStoredFileUrl("task-1/a.png", "file:///mnt/data");
  assert.equal(url.startsWith("file:"), false);
});

test("buildStoredFileUrl 用 http(s) base 正常拼接", () => {
  assert.equal(
    buildStoredFileUrl("task-1/a.png", "https://pub-xxx.r2.dev/"),
    "https://pub-xxx.r2.dev/task-1/a.png"
  );
});

test("normalizeStoredObjectKey 拒绝 file:// 绝对地址", () => {
  assert.equal(normalizeStoredObjectKey("file:///etc/passwd", undefined), undefined);
  assert.equal(normalizeStoredObjectKey("task-1/a.png", undefined), "task-1/a.png");
});
