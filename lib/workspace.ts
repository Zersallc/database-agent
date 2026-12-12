/** An uploaded file, as the chat holds it. `id` is the file's ID in the v1 API. */
export type Attachment = {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number | null;
};

/**
 * Images the model is shown at once, across the whole conversation.
 *
 * shortcut: one, because the vLLM server this runs against refuses a prompt
 * holding more. Raise it once that server runs with a higher
 * `--limit-mm-per-prompt`.
 */
export const MAX_IMAGES = 1;

export type ConnectionStatus = "connected" | "degraded" | "offline" | "unknown";
