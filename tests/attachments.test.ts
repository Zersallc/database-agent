/**
 * Attached files, from the upload to the request the model receives.
 *
 * Everything is real except the model endpoint: the PDFs are generated here and
 * parsed by the library the app uses, and the assertions read the body that
 * would have gone over the wire. That is the point. Attached images were once
 * accepted by the composer and silently never sent, and only a check at the far
 * end would have caught it.
 */

import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { toAnthropicMessages } from "@/lib/agent/providers/anthropic";
import { stores } from "@/lib/providers";
import { createConversation, deleteConversation, type Attachment } from "@/lib/services/conversations";
import { createFile, deleteUnusedFile, readFileBytes, serializeFile, type FileDoc } from "@/lib/services/files";
import { runToCompletion } from "@/lib/services/runs";

import { makePdf } from "./helpers/pdf";

const MODEL_BASE = "http://model.test.invalid/v1";
const ENVIRONMENT: Record<string, string> = {
  MODEL_PROVIDER: "custom",
  MODEL_BASE_URL: MODEL_BASE,
  MODEL_API_KEY: "test-model-key-not-real",
  AGENT_MODEL: "test-model",
};

type Turn = { text: string; call?: { name: string; input: Record<string, unknown> } };
type Part = { type: string; text?: string; image_url?: { url: string } };
type ModelBody = {
  messages: { role: string; content: string | Part[] }[];
  tools?: { function: { name: string } }[];
  tool_choice?: string;
};

let turns: Turn[] = [];
let sent: ModelBody[] = [];
const realFetch = globalThis.fetch;
const saved: Record<string, string | undefined> = {};

before(() => {
  for (const [name, value] of Object.entries(ENVIRONMENT)) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.ok(String(input).startsWith(`${MODEL_BASE}/chat/completions`), `unexpected request to ${input}`);
    const turn = turns[Math.min(sent.length, turns.length - 1)];
    sent.push(JSON.parse(String(init?.body)));
    const delta = turn.call
      ? { tool_calls: [{ index: 0, id: "c1", function: { name: turn.call.name, arguments: JSON.stringify(turn.call.input) } }] }
      : { content: turn.text };
    const chunk = { choices: [{ delta, finish_reason: turn.call ? "tool_calls" : "stop" }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  }) as typeof fetch;
});

after(() => {
  globalThis.fetch = realFetch;
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(() => {
  turns = [];
  sent = [];
});

let tenants = 0;
const tenant = () => `ten_files_${++tenants}`;

function upload(tenantId: string, name: string, mimeType: string, contentBase64: string) {
  return createFile(tenantId, { name, mimeType, contentBase64, userId: "usr_test" });
}

const attach = (doc: FileDoc): Attachment => ({
  file_id: doc.id,
  name: doc.name,
  mime_type: doc.mime_type,
  size_bytes: doc.size_bytes,
});

async function ask(
  tenantId: string,
  conversation: Awaited<ReturnType<typeof createConversation>>,
  content: string,
  attachments: FileDoc[] = []
) {
  return runToCompletion(tenantId, "usr_test", conversation, {
    content,
    attachments: attachments.map(attach),
    responseDetail: "balanced",
    enableThinking: false,
  });
}

/** The question as the model received it on one request. */
const question = (body: ModelBody) => body.messages.findLast((message) => message.role === "user")!.content;

const PNG = "iVBORw0KGgo=";

describe("reading a PDF on upload", () => {
  test("the text comes out page by page", async () => {
    const doc = await upload(tenant(), "a.pdf", "application/pdf", makePdf(["First page", "Second page"]));
    const body = await serializeFile(doc);
    assert.equal(body.page_count, 2);
    assert.equal(body.has_text, true);
  });

  test("a PDF nothing can be read from is accepted and says so", async () => {
    const unreadable = {
      blank: makePdf([""]),
      damaged: Buffer.from("not a pdf").toString("base64"),
    };
    for (const [name, content] of Object.entries(unreadable)) {
      const doc = await upload(tenant(), `${name}.pdf`, "application/pdf", content);
      assert.equal((await serializeFile(doc)).has_text, false, name);
    }
  });

  test("other files are left alone", async () => {
    const body = await serializeFile(await upload(tenant(), "a.png", "image/png", PNG));
    assert.equal(body.page_count, null);
    assert.equal(body.has_text, null);
  });
});

describe("a PDF in a conversation", () => {
  test("the model gets its text, and may state a figure from it without a query", async () => {
    const tenantId = tenant();
    const conversation = await createConversation(tenantId, { userId: "usr_test" });
    const doc = await upload(tenantId, "terms.pdf", "application/pdf", makePdf(["Notice period is 45 days."]));

    turns = [{ text: "The notice period is 45 days (terms.pdf, page 1)." }];
    const run = await ask(tenantId, conversation, "What is the notice period?", [doc]);

    assert.equal(run.status, "succeeded");
    assert.equal(sent.length, 1, "no retry");
    assert.match(String(question(sent[0])), /Notice period is 45 days\.[\s\S]*Question: What is the notice period\?/);
    assert.match(String(sent[0].messages[0].content), /## Attached files/);
    assert.ok(!sent[0].tools?.some((tool) => tool.function.name === "read_pdf"), "a short PDF needs no tool");

    await ask(tenantId, conversation, "And who signs it?");
    assert.match(String(question(sent[1])), /Notice period is 45 days\./, "a follow-up still has the file");
  });

  test("an invented figure is still sent back, without forcing a query", async () => {
    const tenantId = tenant();
    const conversation = await createConversation(tenantId, { userId: "usr_test" });
    const doc = await upload(tenantId, "terms.pdf", "application/pdf", makePdf(["Notice period is 45 days."]));

    turns = [{ text: "The fee is 9,731 dollars." }, { text: "The file does not state a fee." }];
    const run = await ask(tenantId, conversation, "What is the fee?", [doc]);

    assert.equal(run.content, "The file does not state a fee.");
    assert.notEqual(sent[1].tool_choice, "required");
  });

  test("a chart is accepted when its data is in the file, and not otherwise", async () => {
    const tenantId = tenant();
    const conversation = await createConversation(tenantId, { userId: "usr_test" });
    const doc = await upload(tenantId, "q.pdf", "application/pdf", makePdf(["North 120, South 340"]));
    const chart = (data: string) =>
      "```chart\n" + `{"grid": {"left": 37}, "series": [{"type": "bar", "data": [${data}]}]}` + "\n```";

    turns = [{ text: chart("120, 340") }];
    await ask(tenantId, conversation, "Chart the regions", [doc]);
    assert.equal(sent.length, 1);

    sent = [];
    turns = [{ text: chart("120, 999") }, { text: "North is 120 and South is 340." }];
    await ask(tenantId, conversation, "Chart the regions again");
    assert.equal(sent.length, 2);
  });

  test("a long PDF is shown in part, and the rest is searched and read", async () => {
    const tenantId = tenant();
    const conversation = await createConversation(tenantId, { userId: "usr_test" });
    const filler = "Ordinary clause about nothing in particular. ".repeat(50);
    const pages = Array.from({ length: 60 }, (_, index) => `Clause ${index + 1}. ${filler}`);
    pages[54] = `Indemnity cap is 7,250 rials. ${filler}`;
    const doc = await upload(tenantId, "long.pdf", "application/pdf", makePdf(pages));

    turns = [
      { text: "", call: { name: "read_pdf", input: { search: "indemnity cap" } } },
      { text: "", call: { name: "read_pdf", input: { from_page: 55 } } },
      { text: "", call: { name: "read_pdf", input: { from_page: 900 } } },
      { text: "The cap is 7,250 rials (page 55)." },
    ];
    const run = await ask(tenantId, conversation, "What is the indemnity cap?", [doc]);

    assert.equal(run.content, "The cap is 7,250 rials (page 55).");
    assert.match(String(question(sent[0])), /Only pages 1-\d+ shown here/);
    assert.ok(!String(question(sent[0])).includes("7,250"));
    const results = sent[3].messages.filter((message) => message.role === "tool").map((m) => String(m.content));
    assert.match(results[0], /1 of 60 pages match[\s\S]*\[page 55\][\s\S]*7,250/);
    assert.match(results[1], /^\[page 55\][\s\S]*Continue with from_page \d+/);
    assert.match(results[2], /between 1 and 60/);
    assert.ok(run.steps.some((step) => step.label === "Searched long.pdf: indemnity cap"));

    const letter = await upload(tenantId, "letter.pdf", "application/pdf", makePdf(["Signed by Priya Raman."]));
    sent = [];
    turns = [{ text: "Read both." }];
    await ask(tenantId, conversation, "Read this too", [letter]);
    await ask(tenantId, conversation, "And now?", [await upload(tenantId, "long2.pdf", "application/pdf", makePdf(pages))]);
    assert.match(String(question(sent[1])), /Signed by Priya Raman\./, "two long files do not crowd out a short one");
  });
});

describe("an image in a conversation", () => {
  test("the picture reaches the model, and what it shows is not taken for invention", async () => {
    const tenantId = tenant();
    const conversation = await createConversation(tenantId, { userId: "usr_test" });
    const doc = await upload(tenantId, "shot.png", "image/png", PNG);

    turns = [{ text: "The total shown is 8,412." }];
    await ask(tenantId, conversation, "What is the total?", [doc]);

    assert.equal(sent.length, 1);
    const parts = question(sent[0]) as Part[];
    assert.equal(parts[0].image_url?.url, `data:image/png;base64,${PNG}`);
    assert.match(parts[1].text!, /Question: What is the total\?/);
  });

  test("only the newest is sent, and the model is told about the other", async () => {
    const tenantId = tenant();
    const conversation = await createConversation(tenantId, { userId: "usr_test" });
    turns = [{ text: "Seen." }];
    await ask(tenantId, conversation, "Look", [await upload(tenantId, "old.png", "image/png", PNG)]);
    await ask(tenantId, conversation, "And this", [await upload(tenantId, "new.png", "image/png", PNG)]);

    const parts = question(sent[1]) as Part[];
    assert.equal(parts.filter((part) => part.type === "image_url").length, 1);
    assert.match(parts.at(-1)!.text!, /Attached image: "new\.png"[\s\S]*not shown to you: "old\.png"/);
  });

  test("Claude gets it in its own format", () => {
    const [message] = toAnthropicMessages([
      { role: "user", content: "Look", images: [{ mimeType: "image/png", base64: PNG }] },
    ]);
    assert.deepEqual(message.content, [
      { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
      { type: "text", text: "Look" },
    ]);
  });
});

describe("whose files they are", () => {
  test("a run cannot use another workspace's file", async () => {
    const theirs = await upload(tenant(), "theirs.pdf", "application/pdf", makePdf(["Private"]));
    const tenantId = tenant();
    const conversation = await createConversation(tenantId, { userId: "usr_test" });
    turns = [{ text: "Hello." }];
    await assert.rejects(ask(tenantId, conversation, "Read it", [theirs]), { code: "not_found" });
    assert.equal(sent.length, 0);
  });

  test("a file goes with its conversation, unless a second one uses it", async () => {
    const tenantId = tenant();
    const first = await createConversation(tenantId, { userId: "usr_test" });
    const second = await createConversation(tenantId, { userId: "usr_test" });
    const own = await upload(tenantId, "own.pdf", "application/pdf", makePdf(["Own"]));
    const shared = await upload(tenantId, "shared.pdf", "application/pdf", makePdf(["Shared"]));
    turns = [{ text: "Read." }];
    await ask(tenantId, first, "Read", [own, shared]);
    await ask(tenantId, second, "Read", [shared]);

    await assert.rejects(deleteUnusedFile(tenantId, own.id), { code: "resource_conflict" });
    await deleteConversation(tenantId, first.id);

    const record = (doc: FileDoc) => stores().documents.get<FileDoc>("files", tenantId, doc.id);
    assert.equal(await record(own), null);
    assert.equal(await readFileBytes(own), null);
    assert.equal(await stores().blobs.get(`${own.storage_key}.pages.json`), null);
    assert.ok(await record(shared));
    assert.ok(await readFileBytes(shared));
  });

  test("an upload that was never sent can be discarded", async () => {
    const tenantId = tenant();
    const doc = await upload(tenantId, "oops.pdf", "application/pdf", makePdf(["Wrong file"]));
    await deleteUnusedFile(tenantId, doc.id);
    assert.equal(await readFileBytes(doc), null);
  });
});
