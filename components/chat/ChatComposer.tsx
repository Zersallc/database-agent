"use client";

import { useState, type Dispatch, type SetStateAction } from "react";
import { ArrowUpIcon, FileTextIcon, Loader2Icon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  MAX_ATTACHMENTS,
  checkFiles,
  discardFile,
  fileUrl,
  isImage,
  uploadFile,
} from "@/lib/attachments";
import type { Attachment } from "@/lib/workspace";
import { cn } from "@/lib/utils";
import { AttachmentPicker } from "./AttachmentPicker";

export function ChatComposer({
  value,
  onChange,
  attachments,
  onAttachmentsChange,
  onSubmit,
  disabled,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  attachments: Attachment[];
  onAttachmentsChange: Dispatch<SetStateAction<Attachment[]>>;
  onSubmit: () => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  const [errors, setErrors] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState<File[]>([]);

  async function addFiles(files: File[]) {
    if (files.length === 0) return;
    const { accepted, errors: rejected } = checkFiles(files, {
      count: attachments.length + uploading.length,
      images:
        attachments.filter(isImage).length +
        uploading.filter((file) => file.type.startsWith("image/")).length,
    });
    setErrors(rejected);
    setUploading((current) => [...current, ...accepted]);

    await Promise.all(
      accepted.map(async (file) => {
        try {
          const attachment = await uploadFile(file);
          onAttachmentsChange((current) => [...current, attachment]);
        } catch (error) {
          const reason = error instanceof Error ? error.message : "the upload failed";
          setErrors((current) => [...current, `${file.name}: ${reason}`]);
        } finally {
          setUploading((current) => current.filter((other) => other !== file));
        }
      })
    );
  }

  // A file alone is not a question, and sending mid-upload would leave it behind.
  const canSend = Boolean(value.trim()) && uploading.length === 0;

  function submit() {
    if (!canSend) return;
    setErrors([]);
    onSubmit();
  }

  return (
    <div className="space-y-1.5">
      {errors.length > 0 && (
        <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {errors.map((error) => (
            <p key={error}>{error}</p>
          ))}
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void addFiles(Array.from(e.dataTransfer.files));
        }}
        className={cn(
          "relative rounded-2xl border border-border bg-card shadow-sm transition-colors focus-within:border-ring",
          dragging && "border-primary bg-accent/40"
        )}
      >
        {attachments.length + uploading.length > 0 && (
          <div className="flex flex-wrap gap-2 px-3 pt-3">
            {attachments.map((attachment) => (
              <div
                key={attachment.id}
                className={cn(
                  "group relative h-16 overflow-hidden rounded-lg border border-border",
                  isImage(attachment) ? "w-16" : "flex max-w-56 items-center gap-2 pr-7 pl-3 text-xs"
                )}
              >
                {isImage(attachment) ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={fileUrl(attachment.id)}
                    alt={attachment.name}
                    className="size-full object-cover"
                  />
                ) : (
                  <>
                    <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
                    <span className="truncate" title={attachment.name}>{attachment.name}</span>
                  </>
                )}
                <button
                  type="button"
                  aria-label={`Remove ${attachment.name}`}
                  onClick={() => {
                    discardFile(attachment.id);
                    onAttachmentsChange((current) => current.filter((a) => a.id !== attachment.id));
                  }}
                  className="absolute top-0.5 right-0.5 rounded-full bg-background/90 p-0.5 text-foreground opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
                >
                  <XIcon className="size-3" />
                </button>
              </div>
            ))}
            {uploading.map((file, index) => (
              <div
                key={`${file.name}-${index}`}
                role="status"
                className="flex h-16 max-w-56 items-center gap-2 rounded-lg border border-dashed border-border px-3 text-xs text-muted-foreground"
              >
                <Loader2Icon className="size-4 shrink-0 animate-spin" />
                <span className="truncate">Uploading {file.name}</span>
              </div>
            ))}
          </div>
        )}

        {/* `field-sizing-content` (from the shadcn base styles) grows the box as
            the user types; max-h caps it. */}
        <Textarea
          rows={1}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files);
            if (files.length > 0) {
              e.preventDefault();
              void addFiles(files);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={placeholder ?? "Ask about your data…"}
          className="max-h-50 min-h-12 resize-none border-0 bg-transparent py-3 pr-20 pl-4 text-sm shadow-none focus-visible:ring-0 dark:bg-transparent"
        />

        <div className="absolute right-2 bottom-2 flex items-center gap-1">
          <AttachmentPicker
            onFiles={(files) => void addFiles(files)}
            disabled={disabled || attachments.length + uploading.length >= MAX_ATTACHMENTS}
          />
          <Button
            type="submit"
            size="icon-sm"
            aria-label="Send message"
            disabled={disabled || !canSend}
          >
            <ArrowUpIcon />
          </Button>
        </div>
      </form>
    </div>
  );
}
