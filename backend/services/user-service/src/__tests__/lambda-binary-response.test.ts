/**
 * Lambda (API Gateway HTTP API v2): response nhị phân phải base64 (isBase64Encoded) và giải mã đúng từng byte;
 * JSON không bị base64. Không mạng, không DB.
 */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import serverless from "serverless-http";
import { LAMBDA_BINARY_CONTENT_TYPES } from "../config/lambda-binary";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xef, 0xbf, 0xbd, 0x00, 0xff, 0xfe, 0x80]);

const app = express();
app.get("/img", (_req, res) => { res.type("image/png").send(PNG); });
app.get("/pdf", (_req, res) => { res.type("application/pdf").send(PNG); });
app.get("/json", (_req, res) => { res.json({ ok: true }); });
const handler = serverless(app, { provider: "aws", requestId: "x-request-id", binary: LAMBDA_BINARY_CONTENT_TYPES });

function event(path: string) {
  return {
    version: "2.0", routeKey: "$default", rawPath: path, rawQueryString: "",
    headers: { host: "x.execute-api.local" },
    requestContext: { http: { method: "GET", path, protocol: "HTTP/1.1", sourceIp: "127.0.0.1", userAgent: "t" }, requestId: "r1" },
    isBase64Encoded: false,
  };
}

test("PNG -> isBase64Encoded và byte giải mã khớp", async () => {
  const r: any = await handler(event("/img") as any, {} as any);
  assert.equal(r.statusCode, 200);
  assert.equal(r.isBase64Encoded, true);
  assert.deepEqual(Buffer.from(r.body, "base64"), PNG);
});

test("PDF -> base64", async () => {
  const r: any = await handler(event("/pdf") as any, {} as any);
  assert.equal(r.isBase64Encoded, true);
  assert.deepEqual(Buffer.from(r.body, "base64"), PNG);
});

test("JSON không bị base64", async () => {
  const r: any = await handler(event("/json") as any, {} as any);
  assert.equal(r.isBase64Encoded, false);
  assert.deepEqual(JSON.parse(r.body), { ok: true });
});
