/**
 * A gateway answers 503 while the model server behind it restarts; production
 * lost 19 runs to that. The client resends after a short wait instead of
 * failing the answer, but only for gateway statuses and only before anything
 * has streamed.
 */

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

import { OpenAiCompatibleModelClient } from "@/lib/agent/providers/openai-compatible";
import type { ModelRequest } from "@/lib/agent/providers/types";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function answering(...statuses: number[]) {
  let calls = 0;
  globalThis.fetch = (async () => {
    const status = statuses[Math.min(calls++, statuses.length - 1)];
    if (status !== 200) return new Response(JSON.stringify({ detail: "unavailable" }), { status });
    const sse = 'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return () => calls;
}

const request = { system: "", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 10, enableThinking: false, temperature: null, topP: null } as unknown as ModelRequest;
const client = () => new OpenAiCompatibleModelClient({ apiKey: null, baseUrl: "http://model.test/v1", model: "m" });

async function collect() {
  let text = "";
  for await (const event of client().stream(request)) if (event.type === "text_delta") text += event.text;
  return text;
}

test("a 503 is resent and the answer still arrives", async () => {
  const calls = answering(503, 200);
  assert.equal(await collect(), "hi");
  assert.equal(calls(), 2);
});

test("a client error is not resent", async () => {
  const calls = answering(400);
  await assert.rejects(collect(), /400/);
  assert.equal(calls(), 1);
});
