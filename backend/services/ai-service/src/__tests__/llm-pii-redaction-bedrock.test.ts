/**
 * Proves direct identifiers never reach Amazon Bedrock: the recorder replaces
 * bedrock.client.ts's `bedrockRuntimeDeps.send` seam (no AWS account), so the
 * assertion is made on the exact Converse / InvokeModel input the SDK would send.
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

process.env.LLM_PROVIDER = "bedrock";
process.env.EMBEDDING_PROVIDER = "bedrock";
process.env.BEDROCK_REGION = "ap-southeast-1";
process.env.BEDROCK_CHAT_MODEL = "apac.amazon.nova-pro-v1:0";
process.env.BEDROCK_EMBEDDING_MODEL = "cohere.embed-multilingual-v3";
delete process.env.KNOWLEDGE_VECTOR_SIZE;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.LLM_MODEL;
delete process.env.LLM_PII_REDACTION;

const PHONE = "0912 345 678";
const EMAIL = "lan.nguyen@gmail.com";
const USER_TEXT = `Tôi 70kg, cao 172cm, muốn giảm 5kg trong 10 tuần. Zalo ${PHONE}, mail ${EMAIL}.`;

let sent: any[] = [];
let llm: typeof import("../services/llm.service");
let trap: http.Server;

function wire(command: any): string {
  const input = command.input;
  if (input.body) return Buffer.from(input.body).toString("utf8"); // InvokeModel (embedding)
  return JSON.stringify(input); // Converse (chat)
}

test.before(async () => {
  trap = http.createServer((_req, res) => res.writeHead(500).end());
  await new Promise<void>((resolve) => trap.listen(0, "127.0.0.1", resolve));
  const trapUrl = `http://127.0.0.1:${(trap.address() as AddressInfo).port}`;
  process.env.LLM_BASE_URL = trapUrl;
  process.env.OLLAMA_BASE_URL = trapUrl;

  const bedrock = await import("../services/bedrock.client");
  llm = await import("../services/llm.service");
  bedrock.bedrockRuntimeDeps.send = async (command: any) => {
    sent.push(command);
    if (command.input.body) {
      const body = new TextEncoder().encode(JSON.stringify({ embeddings: [Array.from({ length: 1024 }, () => 0.01)] }));
      return { body, $metadata: {} } as any;
    }
    return {
      output: { message: { role: "assistant", content: [{ text: "ok" }] } },
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      $metadata: {},
    } as any;
  };
});

test.after(async () => {
  await new Promise<void>((resolve) => trap.close(() => resolve()));
});

test.beforeEach(() => {
  sent = [];
});

test("chat: phone and email are removed from the Converse request; health data is kept", async () => {
  await llm.llmService.callLLM(`Câu hỏi của user: ${USER_TEXT}`, { systemPrompt: `Hồ sơ: liên hệ ${EMAIL}` });
  assert.equal(sent.length, 1);
  const body = wire(sent[0]);
  assert.ok(!body.includes("345"), "no phone digits may reach Bedrock");
  assert.ok(!body.includes(EMAIL), "no email may reach Bedrock (prompt or system)");
  assert.match(body, /SĐT đã ẩn/);
  assert.match(body, /70kg/, "health context is still sent");
  assert.match(body, /giảm 5kg trong 10 tuần/);
});

test("embedding: a search_query is redacted, a stored document is sent unchanged", async () => {
  await llm.llmService.generateEmbedding(USER_TEXT, { inputType: "search_query" });
  await llm.llmService.generateEmbedding(`Tài liệu tham khảo ${EMAIL}`, { inputType: "search_document" });
  assert.equal(sent.length, 2);
  assert.ok(!wire(sent[0]).includes("345") && !wire(sent[0]).includes(EMAIL));
  assert.ok(wire(sent[1]).includes(EMAIL), "ingested documents are not rewritten");
});

test("LLM_PII_REDACTION=off sends the text unchanged (offline eval reproducibility)", async () => {
  process.env.LLM_PII_REDACTION = "off";
  try {
    await llm.llmService.callLLM(USER_TEXT);
    assert.ok(wire(sent[0]).includes(EMAIL));
  } finally {
    delete process.env.LLM_PII_REDACTION;
  }
});
