/**
 * A run whose process died mid-answer (a deploy, a crash) stayed "running"
 * forever: 9 in production. Reading one past the route's time limit closes it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { stores } from "@/lib/providers";
import { requireRun, type RunDoc } from "@/lib/services/runs";

function run(id: string, status: RunDoc["status"], ageMs: number): RunDoc {
  return {
    id, object: "run", conversation_id: "conv_1", connection_id: null, status,
    request_message_id: null, response_message_id: null, content: null, thinking: null,
    steps: [], model: null, usage: null, error: null, created_by: null,
    created_at: new Date(Date.now() - ageMs).toISOString(), completed_at: null,
  };
}

test("a run open long past the time limit is closed as interrupted, and stays closed", async () => {
  await stores().documents.put("runs", "ten_stale", run("run_old", "running", 3_600_000));
  const read = await requireRun("ten_stale", "run_old");
  assert.equal(read.status, "failed");
  assert.equal(read.error?.code, "run_interrupted");
  assert.ok(read.completed_at);
  const stored = await stores().documents.get<RunDoc>("runs", "ten_stale", "run_old");
  assert.equal(stored?.status, "failed");
});

test("a run still inside the limit, or already finished, is left alone", async () => {
  await stores().documents.put("runs", "ten_stale", run("run_live", "running", 60_000));
  await stores().documents.put("runs", "ten_stale", run("run_done", "succeeded", 3_600_000));
  assert.equal((await requireRun("ten_stale", "run_live")).status, "running");
  assert.equal((await requireRun("ten_stale", "run_done")).status, "succeeded");
});
