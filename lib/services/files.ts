/**
 * Attachments.
 *
 * Bytes go to the blob store; only metadata goes to the document store. Where a
 * driver can sign URLs, downloads go straight from object storage to the
 * browser — a screenshot should not be read into this service's memory and
 * written back out again just to reach the person who uploaded it.
 */

import { ApiError, notFound } from "@/lib/api/errors";
import { newId } from "@/lib/api/ids";
import type { AgentAttachments } from "@/lib/agent/attachments";
import { extractPdfPages } from "@/lib/pdf";
import { stores } from "@/lib/providers";
import { MAX_IMAGES } from "@/lib/workspace";
import type { Attachment } from "./conversations";

/** 20 MiB. Attachments are screenshots and CSVs, not archives. */
const MAX_BYTES = Number(process.env.MAX_UPLOAD_BYTES ?? 20 * 1024 * 1024);
const DOWNLOAD_URL_TTL_SECONDS = 15 * 60;
/** Newest files of a conversation the agent is given. Matches the per-message cap on the API. */
const MAX_FILES_PER_RUN = 10;

const PDF_MIME = "application/pdf";
/** The image formats both model adapters accept. */
const IMAGE_MIMES = ["image/png", "image/jpeg"];

export type FileDoc = {
  id: string;
  object: "file";
  name: string;
  mime_type: string;
  size_bytes: number;
  storage_key: string;
  /** PDFs only: pages in the file, and whether any readable text came out. Null for anything else. */
  page_count?: number | null;
  has_text?: boolean | null;
  /** The first conversation to use this file, which deletes it when it goes. */
  conversation_id?: string | null;
  /** A second conversation uses it too, so deleting either one must leave it alone. */
  shared?: boolean;
  created_by: string | null;
  created_at: string;
};

/** A PDF's extracted pages sit beside its bytes: too big for a document in Firestore. */
const textKey = (storageKey: string) => `${storageKey}.pages.json`;

export async function serializeFile(doc: FileDoc) {
  const url = await stores().blobs.signedUrl(doc.storage_key, DOWNLOAD_URL_TTL_SECONDS);
  return {
    id: doc.id,
    object: doc.object,
    name: doc.name,
    mime_type: doc.mime_type,
    size_bytes: doc.size_bytes,
    download_url: url,
    expires_at: url
      ? new Date(Date.now() + DOWNLOAD_URL_TTL_SECONDS * 1000).toISOString()
      : null,
    page_count: doc.page_count ?? null,
    has_text: doc.has_text ?? null,
    created_at: doc.created_at,
  };
}

export async function requireFile(tenantId: string, fileId: string): Promise<FileDoc> {
  const doc = await stores().documents.get<FileDoc>("files", tenantId, fileId);
  if (!doc) throw notFound("file", fileId);
  return doc;
}

export async function createFile(
  tenantId: string,
  input: { name: string; mimeType: string; contentBase64: string; userId: string }
): Promise<FileDoc> {
  let bytes: Buffer;
  try {
    bytes = Buffer.from(input.contentBase64, "base64");
  } catch {
    throw new ApiError("invalid_request", "'content' is not valid base64.");
  }

  // Base64 silently ignores invalid characters rather than throwing, so an
  // empty decode means the input was not base64 at all.
  if (bytes.byteLength === 0) {
    throw new ApiError("invalid_request", "'content' decoded to zero bytes.");
  }
  if (bytes.byteLength > MAX_BYTES) {
    throw new ApiError(
      "payload_too_large",
      `The file is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB; the limit is ${(MAX_BYTES / 1024 / 1024).toFixed(0)} MB.`,
      { details: { size_bytes: bytes.byteLength, max_bytes: MAX_BYTES } }
    );
  }

  const id = newId("file");
  // Tenant-prefixed so a misconfigured bucket policy still cannot serve one
  // tenant's object under another's path.
  const storageKey = `${tenantId}/files/${id}`;
  const isPdf = input.mimeType === PDF_MIME;
  const pdf = isPdf ? await extractPdfPages(bytes) : null;
  await stores().blobs.put(storageKey, new Uint8Array(bytes), input.mimeType);
  if (pdf?.pages) {
    await stores().blobs.put(
      textKey(storageKey),
      new TextEncoder().encode(JSON.stringify(pdf.pages)),
      "application/json"
    );
  }

  const doc: FileDoc = {
    id,
    object: "file",
    name: input.name,
    mime_type: input.mimeType,
    size_bytes: bytes.byteLength,
    storage_key: storageKey,
    page_count: pdf?.pageCount ?? null,
    has_text: isPdf ? Boolean(pdf?.pages) : null,
    conversation_id: null,
    created_by: input.userId,
    created_at: new Date().toISOString(),
  };
  return stores().documents.put("files", tenantId, doc);
}

/** Raw bytes, for drivers that cannot sign a URL. */
export async function readFileBytes(doc: FileDoc) {
  return stores().blobs.get(doc.storage_key);
}

async function removeFile(tenantId: string, doc: FileDoc): Promise<void> {
  const { blobs, documents } = stores();
  // The record goes last: if a blob delete fails, it is still there to retry from.
  await blobs.delete(doc.storage_key);
  if (doc.has_text) await blobs.delete(textKey(doc.storage_key));
  await documents.delete("files", tenantId, doc.id);
}

/** Deletes an upload that was never sent. One already in a conversation goes with that conversation. */
export async function deleteUnusedFile(tenantId: string, fileId: string): Promise<void> {
  const doc = await requireFile(tenantId, fileId);
  if (doc.conversation_id) {
    throw new ApiError("resource_conflict", "This file is used in a conversation. Delete the conversation to delete it.");
  }
  await removeFile(tenantId, doc);
}

/** Deletes the files only this conversation uses. */
export async function deleteConversationFiles(
  tenantId: string,
  conversationId: string,
  attachments: Attachment[]
): Promise<void> {
  for (const fileId of new Set(attachments.map((attachment) => attachment.file_id))) {
    const doc = await stores().documents.get<FileDoc>("files", tenantId, fileId);
    if (doc && doc.conversation_id === conversationId && !doc.shared) await removeFile(tenantId, doc);
  }
}

/** Records which conversation uses these files, so deletion knows whose they are. */
export async function claimFiles(
  tenantId: string,
  conversationId: string,
  attachments: Attachment[]
): Promise<void> {
  const { documents } = stores();
  for (const { file_id } of attachments) {
    const doc = await documents.get<FileDoc>("files", tenantId, file_id);
    if (!doc || doc.conversation_id === conversationId) continue;
    await documents.patch<FileDoc>(
      "files",
      tenantId,
      file_id,
      doc.conversation_id ? { shared: true } : { conversation_id: conversationId }
    );
  }
}

/**
 * The attachments as this workspace's own records describe them. A caller
 * supplies the name and type alongside the ID; only the ID is believed, and an
 * ID from another workspace is not found.
 */
export async function resolveAttachments(
  tenantId: string,
  attachments: Attachment[]
): Promise<Attachment[]> {
  const docs = await Promise.all(attachments.map(({ file_id }) => requireFile(tenantId, file_id)));
  return docs.map((doc) => ({
    file_id: doc.id,
    name: doc.name,
    mime_type: doc.mime_type,
    size_bytes: doc.size_bytes,
  }));
}

/**
 * Everything attached to a conversation, read into what the agent is given.
 *
 * `earlier` is newest first. Earlier files come along because stored history is
 * text only: without them a follow-up about a PDF would reach a model that has
 * never seen it. Nothing is dropped quietly: whatever cannot be shown is named
 * in `notShown` with the reason.
 */
export async function loadAttachments(
  tenantId: string,
  current: Attachment[],
  earlier: Attachment[]
): Promise<AgentAttachments> {
  const { documents, blobs } = stores();
  const out: AgentAttachments = { pdfs: [], images: [], notShown: [] };
  const seen = new Set<string>();
  const names = new Map<string, number>();

  for (const attachment of [...current, ...earlier]) {
    if (seen.has(attachment.file_id)) continue;
    seen.add(attachment.file_id);

    // The model picks a PDF by name, so two files called report.pdf need telling apart.
    const uses = (names.get(attachment.name) ?? 0) + 1;
    names.set(attachment.name, uses);
    const name = uses > 1 ? `${attachment.name} (${uses})` : attachment.name;

    if (seen.size > MAX_FILES_PER_RUN) {
      out.notShown.push({ name, reason: `only the newest ${MAX_FILES_PER_RUN} files are read` });
      continue;
    }

    const doc = await documents.get<FileDoc>("files", tenantId, attachment.file_id);
    if (doc?.mime_type === PDF_MIME) {
      const text = doc.has_text ? await blobs.get(textKey(doc.storage_key)) : null;
      if (text) {
        const pages = JSON.parse(new TextDecoder().decode(text.body)) as string[];
        out.pdfs.push({ name, pages, pageCount: doc.page_count ?? pages.length });
      } else {
        out.notShown.push({
          name,
          reason: doc.has_text ? "its contents are no longer stored" : "no readable text (scanned, password-protected or damaged)",
        });
      }
    } else if (doc && IMAGE_MIMES.includes(doc.mime_type)) {
      if (out.images.length >= MAX_IMAGES) {
        out.notShown.push({ name, reason: `the model is shown ${MAX_IMAGES} image at a time, the newest` });
        continue;
      }
      const image = await blobs.get(doc.storage_key);
      if (image) {
        out.images.push({ name, mimeType: doc.mime_type, base64: Buffer.from(image.body).toString("base64") });
      } else {
        out.notShown.push({ name, reason: "its contents are no longer stored" });
      }
    } else {
      out.notShown.push({ name, reason: doc ? `${doc.mime_type} files cannot be read` : "it is no longer stored" });
    }
  }
  return out;
}
