"use client";

import { useEffect, useRef, useState } from "react";
import { AnimatePresence } from "framer-motion";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/app-shell/PageHeader";
import {
  appendLocalMessage,
  touchConversation,
  updateLocalMessage,
  useWorkspace,
  waitForMessages,
  type StoreConversation,
} from "@/lib/chat-store";
import { useProfile } from "@/lib/profile";
import { useSettings } from "@/lib/settings-store";
import type { Attachment } from "@/lib/workspace";
import { ChatComposer } from "./ChatComposer";
import { MessageBubble } from "./MessageBubble";
import { AgentStatusBlock, type AgentStep } from "./blocks/AgentStatusBlock";

/** One line per `event:`/`data:` block in a text/event-stream body. */
async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let boundary: number;
    while ((boundary = buffer.indexOf("\n\n")) !== -1) {
      const chunk = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);

      let event = "message";
      const dataLines: string[] = [];
      for (const line of chunk.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length > 0) yield { event, data: dataLines.join("\n") };
    }
  }
}

export function ChatWorkspace() {
  const {
    activeConversation,
    activeConnection,
    connections,
    hasEnabledLibrary,
    loading: workspaceLoading,
    error: workspaceError,
  } = useWorkspace();
  const settings = useSettings();
  const profile = useProfile();
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  // Keyed by conversation id -- otherwise a run started in one chat leaves
  // this state true/populated while the user has switched to another chat,
  // and "Analyzing database" (plus the disabled composer) shows up there too.
  const [runningIds, setRunningIds] = useState<Set<string>>(new Set());
  const [stepsByConversation, setStepsByConversation] = useState<Record<string, AgentStep[]>>({});
  const bottomRef = useRef<HTMLDivElement>(null);

  const messages = activeConversation.messages;
  const running = runningIds.has(activeConversation.id);
  const liveSteps = stepsByConversation[activeConversation.id] ?? [];

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, running, liveSteps.length]);

  async function send(text: string) {
    const trimmed = text.trim();
    if (!trimmed || !activeConversation.id || runningIds.has(activeConversation.id)) return;

    const conversationId = activeConversation.id;
    const userMessageId = crypto.randomUUID();
    const assistantMessageId = crypto.randomUUID();

    const sent = attachments;
    setInput("");
    setAttachments([]);
    setStepsByConversation((prev) => ({ ...prev, [conversationId]: [] }));
    setRunningIds((prev) => new Set(prev).add(conversationId));

    try {
      // Otherwise a message sent the instant a conversation is opened can
      // append before that conversation's history finishes loading, and the
      // history fetch then overwrites it when it lands.
      await waitForMessages(conversationId);

      appendLocalMessage(conversationId, {
        id: userMessageId,
        role: "user",
        content: trimmed,
        attachments: sent,
      });
      appendLocalMessage(conversationId, {
        id: assistantMessageId,
        role: "assistant",
        content: "",
        streaming: true,
      });

      const res = await fetch(`/api/v1/conversations/${conversationId}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          content: trimmed,
          attachments: sent.map((file) => ({
            file_id: file.id,
            name: file.name,
            mime_type: file.mimeType,
            size_bytes: file.sizeBytes ?? undefined,
          })),
          connection_id: activeConnection.id || undefined,
          response_detail: settings.responseDetail,
          enable_thinking: settings.enableThinking,
          stream: true,
        }),
      });

      if (!res.ok || !res.body) {
        throw new Error(`The agent could not be reached (${res.status}).`);
      }

      let finalContent = "";
      let finalThinking = "";
      for await (const { event, data } of parseSse(res.body)) {
        const payload = JSON.parse(data);
        if (event === "run.step") {
          setStepsByConversation((prev) => ({
            ...prev,
            [conversationId]: [...(prev[conversationId] ?? []), payload.step],
          }));
        } else if (event === "run.content_reset") {
          // The agent is retrying this turn; what arrived so far is being
          // replaced, not continued — the discarded turn's reasoning goes too.
          finalContent = "";
          finalThinking = "";
          updateLocalMessage(conversationId, assistantMessageId, {
            content: "",
            thinking: "",
            streaming: true,
          });
        } else if (event === "run.content_delta") {
          finalContent += payload.delta;
          updateLocalMessage(conversationId, assistantMessageId, { content: finalContent, streaming: true });
        } else if (event === "run.thinking_delta") {
          finalThinking += payload.delta;
          updateLocalMessage(conversationId, assistantMessageId, { thinking: finalThinking, streaming: true });
        } else if (event === "run.completed") {
          updateLocalMessage(conversationId, assistantMessageId, {
            content: payload.run.content ?? finalContent,
            thinking: payload.run.thinking ?? finalThinking,
            streaming: false,
            usage: payload.run.usage,
            durationMs: payload.run.duration_ms,
            // Carried straight from the stream so the executed queries can be
            // rendered without fetching a run that just arrived.
            runId: payload.run.id,
            steps: payload.run.steps,
          });
        } else if (event === "run.failed") {
          updateLocalMessage(conversationId, assistantMessageId, {
            content: `**Something went wrong.**\n\n${payload.error?.message ?? payload.run?.error?.message ?? "The agent could not answer."}`,
            streaming: false,
            // Failed runs still get a durable RunDoc — carrying the id through
            // lets a failed answer be reported, same as a successful one.
            runId: payload.run?.id ?? null,
          });
        }
      }

      // The first question titles the conversation server-side — refresh the
      // sidebar's copy so it stops saying "New chat".
      const convRes = await fetch(`/api/v1/conversations/${conversationId}`);
      if (convRes.ok) {
        const doc = await convRes.json();
        touchConversation({
          id: doc.id,
          title: doc.title,
          connectionId: doc.connection_id,
          updatedAt: doc.updated_at,
        } satisfies StoreConversation);
      }
    } catch (error) {
      updateLocalMessage(conversationId, assistantMessageId, {
        content: `**Something went wrong.**\n\n${error instanceof Error ? error.message : "Please try again."}`,
        streaming: false,
      });
    } finally {
      setRunningIds((prev) => {
        const next = new Set(prev);
        next.delete(conversationId);
        return next;
      });
      setStepsByConversation((prev) => {
        const { [conversationId]: _discard, ...rest } = prev;
        return rest;
      });
    }
  }

  if (workspaceLoading) {
    return (
      <div className="flex h-svh flex-col">
        <PageHeader title="Chat" />
        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
          Loading workspace…
        </div>
      </div>
    );
  }

  // A workspace may have a database connection, an enabled document library,
  // both, or (blocked below) neither — connections.length alone used to be
  // the whole story before media connections existed; it no longer is.
  if (workspaceError || (connections.length === 0 && !hasEnabledLibrary)) {
    return (
      <div className="flex h-svh flex-col">
        <PageHeader title="Chat" />
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground">
          <p>{workspaceError ?? "No database connection or document library is set up for this workspace yet."}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-svh flex-col">
      <PageHeader
        title={activeConversation.title}
        actions={
          <Badge variant="secondary">Sys.Lab Database Ai Agent</Badge>
        }
      />

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-4 py-6">
          {!activeConversation.messagesLoaded ? (
            <div className="py-16 text-center text-sm text-muted-foreground">
              Loading conversation…
            </div>
          ) : messages.length === 0 && !running ? (
            <div className="flex flex-col items-center gap-6 py-16 text-center">
              <div>
                <h1 className="text-2xl font-semibold">
                  Ask anything about your data
                </h1>
                {profile?.company_name && (
                  <p className="mt-1 text-sm text-muted-foreground">
                    Connected to {profile.company_name}
                  </p>
                )}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-5">
              <AnimatePresence initial={false}>
                {messages
                  // An empty streaming placeholder has nothing to show yet —
                  // the status block below is what tells the user something
                  // is happening. Once text starts arriving it renders normally.
                  .filter((message) => message.content || !message.streaming)
                  .map((message, index, shown) => (
                    <MessageBubble
                      key={message.id}
                      message={message}
                      isLatest={index === shown.length - 1}
                    />
                  ))}
              </AnimatePresence>

              {running && (
                <AgentStatusBlock
                  steps={
                    liveSteps.length > 0
                      ? liveSteps
                      : [{ label: "Thinking…", status: "active" }]
                  }
                />
              )}
            </div>
          )}
          <div ref={bottomRef} />
        </div>
      </div>

      <div className="shrink-0 border-t border-border bg-background px-4 py-3">
        <div className="mx-auto w-full max-w-3xl">
          <ChatComposer
            value={input}
            onChange={setInput}
            attachments={attachments}
            onAttachmentsChange={setAttachments}
            onSubmit={() => void send(input)}
            disabled={running}
            // A media-only workspace has no real activeConnection (its id is
            // the "" fallback, name "No connection") — naming it here would
            // read as broken, so fall back to a source-agnostic placeholder.
            placeholder={activeConnection.id ? `Ask ${activeConnection.name} anything…` : "Ask anything…"}
          />
        </div>
      </div>
    </div>
  );
}
