/**
 * csrf.ts 同源校验回归测试。
 *
 * csrf.ts 使用扩展名省略的相对 import，Node 原生 ESM 直接跑 TS 无法解析，
 * 因此先 esbuild 打包再跑：
 *   npx esbuild src/auth/csrf.test.ts --bundle --platform=node --format=esm --outfile=<tmp>/csrf.test.mjs
 *   node --test <tmp>/csrf.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { enforceSameOriginForUnsafeRequest } from "./csrf.ts";

function makeRequest(url: string, headers: Record<string, string> = {}, method = "POST"): Request {
  return new Request(url, { method, headers });
}

test("同主机、http/https 因代理终止 TLS 不一致时放行", () => {
  assert.doesNotThrow(() => enforceSameOriginForUnsafeRequest(
    makeRequest("http://model.chenyande.com/admin/api/upstreams", {
      Origin: "https://model.chenyande.com",
      "Sec-Fetch-Site": "same-origin"
    })
  ));
});

test("同主机、缺省端口与显式默认端口一致时放行", () => {
  assert.doesNotThrow(() => enforceSameOriginForUnsafeRequest(
    makeRequest("http://localhost/admin/api/upstreams", {
      Origin: "http://localhost:80",
      "Sec-Fetch-Site": "same-origin"
    })
  ));
});

test("不同主机的 Origin 被拒绝", () => {
  assert.throws(
    () => enforceSameOriginForUnsafeRequest(
      makeRequest("http://model.chenyande.com/admin/api/upstreams", {
        Origin: "https://evil.example.com",
        "Sec-Fetch-Site": "cross-site"
      })
    ),
    /Cross-origin requests are not allowed/
  );
});

test("不同端口的 Origin 被拒绝", () => {
  assert.throws(
    () => enforceSameOriginForUnsafeRequest(
      makeRequest("http://localhost:8787/admin/api/upstreams", {
        Origin: "http://localhost:9999",
        "Sec-Fetch-Site": "same-origin"
      })
    ),
    /Cross-origin requests are not allowed/
  );
});

test("Sec-Fetch-Site 为 cross-site 时被拒绝", () => {
  assert.throws(
    () => enforceSameOriginForUnsafeRequest(
      makeRequest("http://model.chenyande.com/admin/api/upstreams", {
        Origin: "http://model.chenyande.com",
        "Sec-Fetch-Site": "cross-site"
      })
    ),
    /Cross-origin requests are not allowed/
  );
});

test("无 Origin 头的请求（非浏览器客户端）放行", () => {
  assert.doesNotThrow(() => enforceSameOriginForUnsafeRequest(
    makeRequest("http://model.chenyande.com/admin/api/upstreams")
  ));
});

test("安全方法不受影响", () => {
  assert.doesNotThrow(() => enforceSameOriginForUnsafeRequest(
    makeRequest("http://model.chenyande.com/admin/api/overview", {
      Origin: "https://evil.example.com"
    }, "GET")
  ));
});
