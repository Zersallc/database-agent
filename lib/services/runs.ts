/**
 * Agent runs.
 *
 * A run is the unit of work behind "ask a question": it appends the user's
 * message, drives the agent loop, records every query the agent ran, appends
 * the reply, and stores the trace. One request in, a durable, auditable record
 * out.
 *
 * The run record is written before the agent starts and updated when it
 * finishes, so a client that loses the connection mid-answer can still fetch
 * `GET /v1/runs/{id}` and find out what happened.
 */

import { ApiError, toApiError } from "@/lib/api/errors";
import { newId } from "@/lib/api/ids";
import { runAgent, type AgentEvent, type AgentStep } from "@/lib/agent";
import type { ResponseDetail } from "@/lib/agent/prompt";
import { stores } from "@/lib/providers";
import { requireConnection, type ConnectionDoc } from "./connections";
import {
  appendMessage,
  conversationHistory,
  type Attachment,
  type ConversationDoc,
} from "./conversations";
import { loadAttachments, resolveAttachments } from "./files";
import { resolveConnectors } from "./mcp-connectors";
import { resolveModelClient } from "./model-providers";
import { buildAgentContext } from "./playbook";
import { resolveSources } from "./sources";
import { notFound } from "@/lib/api/errors";

export type RunDoc = {
  id: string;
  object: "run";
  conversation_id: string;
  connection_id: string | null;
  status: "queued" | "running" | "succeeded" | "failed";
  request_message_id: string | null;
  response_message_id: string | null;
  content: string | null;
  thinking: string | null;
  steps: AgentStep[];
  model: string | null;
  usage: { input_tokens: number; output_tokens: number } | null;
  error: { code: string; message: string } | null;
  created_by: string | null;
  created_at: string;
  completed_at: string | null;
};

export function serializeRun(doc: RunDoc) {
  return {
    id: doc.id,
    object: doc.object,
    conversation_id: doc.conversation_id,
    connection_id: doc.connection_id,
    status: doc.status,
    request_message_id: doc.request_message_id,
    response_message_id: doc.response_message_id,
    content: doc.content,
    thinking: doc.thinking,
    steps: doc.steps,
    model: doc.model,
    usage: doc.usage,
    duration_ms: doc.completed_at
      ? new Date(doc.completed_at).getTime() - new Date(doc.created_at).getTime()
      : null,
    error: doc.error,
    created_at: doc.created_at,
    completed_at: doc.completed_at,
  };
}

/**
 * A run route may live 300 s (maxDuration); one still open well past that lost
 * its process — a deploy or crash mid-answer — and nothing else will close it.
 */
const RUN_DEADLINE_MS = 360_000;

export async function requireRun(tenantId: string, runId: string): Promise<RunDoc> {
  const doc = await stores().documents.get<RunDoc>("runs", tenantId, runId);
  if (!doc) throw notFound("run", runId);
  const open = doc.status === "running" || doc.status === "queued";
  if (!open || Date.now() - Date.parse(doc.created_at) <= RUN_DEADLINE_MS) return doc;

  const closed: RunDoc = {
    ...doc,
    status: "failed",
    error: {
      code: "run_interrupted",
      message: "The run stopped before it finished, most likely because the server restarted. Ask the question again.",
    },
    completed_at: new Date().toISOString(),
  };
  await stores().documents.put("runs", tenantId, closed);
  return closed;
}

export type CreateRunInput = {
  content: string;
  attachments?: Attachment[];
  connectionId?: string;
  responseDetail: ResponseDetail;
  enableThinking: boolean;
  /** True when `userId` is signed in and asking, not an API key they made. Connectors with a personal sign-in need it. */
  asPerson?: boolean;
};

/** API-level event, mirroring the `RunEvent` schema in the contract. */
export type RunEvent =
  | { type: "run.created"; run_id: string; run: ReturnType<typeof serializeRun> }
  | { type: "run.step"; run_id: string; step: AgentStep }
  | { type: "run.content_delta"; run_id: string; delta: string }
  | { type: "run.thinking_delta"; run_id: string; delta: string }
  /**
   * Discard the deltas sent so far. The agent retried the turn, and what was
   * streamed is being replaced rather than continued.
   */
  | { type: "run.content_reset"; run_id: string }
  | { type: "run.completed"; run_id: string; run: ReturnType<typeof serializeRun> }
  | { type: "run.failed"; run_id: string; run: ReturnType<typeof serializeRun>; error: unknown };

/**
 * Executes a run, yielding events as it goes.
 *
 * Both the streaming and non-streaming endpoints drive this same generator —
 * the difference is only whether the caller forwards the events or drains them
 * and returns the final record. That keeps the two paths from drifting, which
 * is how a streamed answer and a fetched one end up disagreeing.
 */
export async function* executeRun(
  tenantId: string,
  userId: string,
  conversation: ConversationDoc,
  input: CreateRunInput
): AsyncGenerator<RunEvent> {
  const { documents } = stores();
  const now = new Date().toISOString();
  const runId = newId("run");

  // Kept for the run record's own connection_id field (informational — which
  // connection was "primary" when this run started) and for the case a
  // caller explicitly names one. The agent itself gets every connection
  // this tenant has, not just this one — see agentConnections below.
  const connectionId = input.connectionId ?? conversation.connection_id;
  let connection: ConnectionDoc | null = null;
  if (connectionId) {
    connection = await requireConnection(tenantId, connectionId);
  }

  const attachments = await resolveAttachments(tenantId, input.attachments ?? []);

  const requestMessage = await appendMessage(tenantId, conversation, {
    role: "user",
    content: input.content,
    attachments,
  });

  let run: RunDoc = {
    id: runId,
    object: "run",
    conversation_id: conversation.id,
    connection_id: connection?.id ?? null,
    status: "running",
    request_message_id: requestMessage.id,
    response_message_id: null,
    content: null,
    thinking: null,
    steps: [],
    model: null,
    usage: null,
    error: null,
    created_by: userId,
    created_at: now,
    completed_at: null,
  };
  await documents.put("runs", tenantId, run);
  yield { type: "run.created", run_id: runId, run: serializeRun(run) };

  let closeConnectors = async () => {};
  try {
    const earlier = (await conversationHistory(tenantId, conversation.id))
      // The question was just appended; the agent receives it separately.
      .filter((message) => message.id !== requestMessage.id);
    const history = earlier.map((message) => ({ role: message.role, content: message.content }));

    const earlierAttachments = earlier.reverse().flatMap((message) => message.attachments ?? []);
    const hasAttachments = attachments.length + earlierAttachments.length > 0;

    const playbookContext = await buildAgentContext(tenantId);

    // The databases and document libraries this workspace may use, decided by
    // the application before the model is asked anything. See
    // lib/services/sources.ts for why the model never chooses among them.
    const { databases: agentConnections, libraries } = await resolveSources({ tenantId, userId });

    const { connectors, close } = await resolveConnectors(tenantId, input.asPerson ? userId : null);
    closeConnectors = close;

    let final: Extract<AgentEvent, { type: "completed" }> | null = null;
    let failure: ApiError | null = null;
    const steps: AgentStep[] = [];

    // Resolved per run rather than cached: rotating a key or switching provider
    // in settings must take effect on the next question, not the next deploy.
    const resolved = await resolveModelClient(tenantId);

    // Fixed to this app's own Postgres schema (Report/Inventory/item_sustainability),
    // not the dynamically-configured `connection` above — a conversation's chosen
    // data source has no bearing on whether the ESG report pipeline is available.
    const reportGenerator: NonNullable<Parameters<typeof runAgent>[0]["reportGenerator"]> = {
      generate: async ({ hospitalName, hospitalGroup, year, month }) => {
        const { aggregateEsgReport } = await import("./esg-report");
        const { renderEsgReportPdf } = await import("@/lib/reports/esg-pdf");
        const { renderEsgReportExcel } = await import("@/lib/reports/esg-excel");
        const { createReportFile } = await import("./report-files");
        const { getEffectiveBranding } = await import("./report-settings");

        const scope = hospitalName
          ? ({ kind: "hospital", hospitalName } as const)
          : ({ kind: "group", hospitalGroup: hospitalGroup! } as const);
        const [data, branding] = await Promise.all([
          aggregateEsgReport({ scope, year, month }),
          getEffectiveBranding(tenantId),
        ]);
        const scopeSlug = (hospitalName ?? hospitalGroup ?? "report").replace(/[^a-z0-9]+/gi, "-");
        const periodSlug = month ? `${year}-${String(month).padStart(2, "0")}` : `${year}`;
        const slug = `${scopeSlug}-${periodSlug}`;

        const pdfBranding = {
          companyName: branding.companyName,
          logoDataUrl:
            branding.logoBase64 && branding.logoMimeType
              ? `data:${branding.logoMimeType};base64,${branding.logoBase64}`
              : null,
        };
        const excelBranding = {
          companyName: branding.companyName,
          logo:
            branding.logoBase64 && branding.logoMimeType
              ? {
                  base64: branding.logoBase64,
                  extension: (branding.logoMimeType === "image/png" ? "png" : "jpeg") as "png" | "jpeg",
                }
              : null,
        };

        const [pdfBytes, xlsxBytes] = await Promise.all([
          renderEsgReportPdf(data, pdfBranding),
          renderEsgReportExcel(data, excelBranding),
        ]);

        const [pdfDoc, xlsxDoc] = await Promise.all([
          createReportFile(tenantId, {
            name: `esg-report-${slug}.pdf`,
            mimeType: "application/pdf",
            bytes: pdfBytes,
            userId,
          }),
          createReportFile(tenantId, {
            name: `esg-report-${slug}.xlsx`,
            mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            bytes: xlsxBytes,
            userId,
          }),
        ]);

        return {
          itemsRemoved: data.itemsRemoved,
          files: [
            { name: pdfDoc.name, downloadUrl: `/api/v1/reports/${pdfDoc.id}/download` },
            { name: xlsxDoc.name, downloadUrl: `/api/v1/reports/${xlsxDoc.id}/download` },
          ],
        };
      },
    };

    for await (const event of runAgent({
      question: input.content,
      history,
      playbookContext,
      responseDetail: input.responseDetail,
      enableThinking: input.enableThinking,
      connections: agentConnections,
      client: resolved?.client ?? null,
      reportGenerator,
      libraries,
      connectors,
      ...(hasAttachments
        ? { attachments: await loadAttachments(tenantId, attachments, earlierAttachments) }
        : {}),
    })) {
      if (event.type === "step") {
        steps.push(event.step);
        yield { type: "run.step", run_id: runId, step: event.step };
      } else if (event.type === "delta") {
        yield { type: "run.content_delta", run_id: runId, delta: event.text };
      } else if (event.type === "thinking_delta") {
        yield { type: "run.thinking_delta", run_id: runId, delta: event.text };
      } else if (event.type === "reset") {
        yield { type: "run.content_reset", run_id: runId };
      } else if (event.type === "completed") {
        final = event;
      } else {
        failure = event.error;
      }
    }

    if (failure || !final) {
      throw failure ?? new ApiError("upstream_model_error", "The agent produced no answer.");
    }

    const completedAt = new Date().toISOString();
    const responseMessage = await appendMessage(tenantId, conversation, {
      role: "assistant",
      content: final.content,
      thinking: final.thinking,
      runId,
      usage: final.usage,
      durationMs: new Date(completedAt).getTime() - new Date(run.created_at).getTime(),
    });

    run = {
      ...run,
      status: "succeeded",
      response_message_id: responseMessage.id,
      content: final.content,
      thinking: final.thinking,
      steps: final.steps.length ? final.steps : steps,
      model: final.model,
      usage: final.usage,
      completed_at: completedAt,
    };
    await documents.put("runs", tenantId, run);
    yield { type: "run.completed", run_id: runId, run: serializeRun(run) };
  } catch (error) {
    const apiError = toApiError(error);
    run = {
      ...run,
      status: "failed",
      error: { code: apiError.code, message: apiError.message },
      completed_at: new Date().toISOString(),
    };
    await documents.put("runs", tenantId, run);
    yield {
      type: "run.failed",
      run_id: runId,
      run: serializeRun(run),
      error: apiError.toBody(runId),
    };
  } finally {
    // Not awaited: a connector slow to hang up must not hold the answer back.
    void closeConnectors();
  }
}

/** Drains a run and returns the final record. Throws if the run failed. */
export async function runToCompletion(
  tenantId: string,
  userId: string,
  conversation: ConversationDoc,
  input: CreateRunInput
): Promise<RunDoc> {
  let run: RunDoc | null = null;

  for await (const event of executeRun(tenantId, userId, conversation, input)) {
    if (event.type === "run.completed") {
      run = (await stores().documents.get<RunDoc>("runs", tenantId, event.run_id))!;
    } else if (event.type === "run.failed") {
      const failed = await stores().documents.get<RunDoc>("runs", tenantId, event.run_id);
      throw new ApiError(
        (failed?.error?.code as never) ?? "upstream_model_error",
        failed?.error?.message ?? "The run failed.",
        { details: { run_id: event.run_id } }
      );
    }
  }

  if (!run) throw new ApiError("internal_error", "The run produced no result.");
  return run;
}

/**
 * Server-sent events.
 *
 * A run can take a minute — schema read, model turn, query, another model turn.
 * Without streaming the client stares at nothing and proxies start timing out
 * connections that look idle.
 */
export function runToSseStream(
  tenantId: string,
  userId: string,
  conversation: ConversationDoc,
  input: CreateRunInput,
  requestId: string
): Response {
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: RunEvent) => {
        controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
      };
      try {
        for await (const event of executeRun(tenantId, userId, conversation, input)) {
          send(event);
        }
      } catch (error) {
        const apiError = toApiError(error);
        controller.enqueue(
          encoder.encode(
            `event: run.failed\ndata: ${JSON.stringify({
              type: "run.failed",
              error: apiError.toBody(requestId),
            })}\n\n`
          )
        );
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    status: 201,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      // Nginx and several CDNs buffer responses by default, which turns a
      // stream into one delivery at the end. This opts out.
      "X-Accel-Buffering": "no",
      "X-Request-Id": requestId,
    },
  });
}
