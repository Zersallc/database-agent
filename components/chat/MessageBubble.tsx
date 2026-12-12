"use client";

import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import { FileTextIcon, SparklesIcon } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Markdown } from "./Markdown";
import { ReportResponseButton } from "./ReportResponseDialog";
import { ExecutedQueryBlock } from "./blocks/ExecutedQueryBlock";
import { ThinkingBlock } from "./blocks/ThinkingBlock";
import { queriesForRun, resultSignature, type ExecutedQuery } from "./blocks/sql/executed";
import { fileUrl, isImage } from "@/lib/attachments";
import type { StoreMessage } from "@/lib/chat-store";
import type { Attachment } from "@/lib/workspace";

function AttachmentGrid({ attachments }: { attachments: Attachment[] }) {
  const [open, setOpen] = useState<Attachment | null>(null);

  return (
    <>
      <div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
        {attachments.filter((attachment) => !isImage(attachment)).map((attachment) => (
          <a
            key={attachment.id}
            href={fileUrl(attachment.id)}
            download={attachment.name}
            className="flex max-w-64 items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs transition-colors hover:bg-accent"
          >
            <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate" title={attachment.name}>{attachment.name}</span>
          </a>
        ))}
        {attachments.filter(isImage).map((attachment) => (
          <button
            key={attachment.id}
            type="button"
            onClick={() => setOpen(attachment)}
            className="overflow-hidden rounded-lg border border-border transition-opacity hover:opacity-90"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={fileUrl(attachment.id)}
              alt={attachment.name}
              className="max-h-40 max-w-56 object-cover"
            />
          </button>
        ))}
      </div>

      <Dialog open={open !== null} onOpenChange={() => setOpen(null)}>
        <DialogContent className="max-w-3xl">
          <DialogTitle className="truncate text-sm">{open?.name}</DialogTitle>
          {open && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={fileUrl(open.id)}
              alt={open.name}
              className="max-h-[75vh] w-full rounded-lg object-contain"
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function UsageLine({ message }: { message: StoreMessage }) {
  if (message.streaming || !message.usage) return null;
  const { input_tokens, output_tokens } = message.usage;
  const total = input_tokens + output_tokens;
  const seconds = message.durationMs ? (message.durationMs / 1000).toFixed(1) : null;

  return (
    <span>
      {total.toLocaleString()} tokens ({input_tokens.toLocaleString()} in ·{" "}
      {output_tokens.toLocaleString()} out)
      {seconds && ` · ${seconds}s`}
    </span>
  );
}

/** Usage line and Report button share a row — both are only meaningful once the run is done. */
function MessageFooter({ message }: { message: StoreMessage }) {
  if (message.streaming || !message.runId) return null;
  return (
    <div className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
      <UsageLine message={message} />
      <ReportResponseButton runId={message.runId} preview={message.content} />
    </div>
  );
}

export function MessageBubble({
  message,
  isLatest = false,
}: {
  message: StoreMessage;
  /** Only the newest message may auto-run its SQL. See Markdown's `autoRun`. */
  isLatest?: boolean;
}) {
  const isUser = message.role === "user";
  const attachments = message.attachments ?? [];

  // The queries this message's run actually executed. Rendered from the query
  // records, so the SQL on screen is the statement the database received
  // rather than the model's retyping of it afterwards.
  const [queries, setQueries] = useState<ExecutedQuery[]>([]);
  const runId = message.runId;
  const steps = message.steps;
  useEffect(() => {
    if (isUser || (!runId && !steps)) return;
    let cancelled = false;
    queriesForRun(runId, steps).then((found) => {
      if (!cancelled) setQueries(found);
    });
    return () => {
      cancelled = true;
    };
  }, [isUser, runId, steps]);

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2, ease: "easeOut" }}
      className={isUser ? "flex flex-col items-end" : "flex gap-3"}
    >
      {!isUser && (
        <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground">
          <SparklesIcon className="size-3.5" />
        </div>
      )}

      {isUser ? (
        <>
          {attachments.length > 0 && <AttachmentGrid attachments={attachments} />}
          {message.content && (
            <div className="max-w-[85%] rounded-2xl rounded-br-md bg-primary px-3.5 py-2 text-sm whitespace-pre-wrap text-primary-foreground">
              {message.content}
            </div>
          )}
        </>
      ) : (
        <div className="min-w-0 flex-1 text-sm">
          {queries.map((query, index) => (
            <ExecutedQueryBlock
              key={query.id}
              query={query}
              // The last query of a run is the one the answer rests on; the
              // ones before it are schema and value lookups on the way there.
              showResults={index === queries.length - 1}
            />
          ))}
          {message.thinking && <ThinkingBlock thinking={message.thinking} />}
          <Markdown
            content={message.content}
            autoRun={isLatest}
            renderedResults={
              new Set(queries.map((q) => resultSignature(q.columns, q.rows)))
            }
          />
          <MessageFooter message={message} />
        </div>
      )}
    </motion.div>
  );
}
