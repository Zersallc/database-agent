"use client";

import { MAX_IMAGES, type Attachment } from "./workspace";

const MB = 1024 * 1024;

/** What can be attached, and how big each may be. The PDF limit matches the server's MAX_UPLOAD_BYTES default. */
const MAX_BYTES: Record<string, number> = {
  "image/png": 5 * MB,
  "image/jpeg": 5 * MB,
  "application/pdf": 20 * MB,
};
export const ACCEPT_ATTRIBUTE = Object.keys(MAX_BYTES).join(",");
export const MAX_ATTACHMENTS = 4;

export const isImage = (file: { mimeType: string }) => file.mimeType.startsWith("image/");
export const fileUrl = (id: string) => `/api/v1/files/${id}?download=true`;

/**
 * Splits picked files into those worth uploading and the reasons the rest are
 * not, so the composer can show every problem at once.
 */
export function checkFiles(
  files: File[],
  already: { count: number; images: number }
): { accepted: File[]; errors: string[] } {
  const accepted: File[] = [];
  const errors: string[] = [];
  let { count, images } = already;

  for (const file of files) {
    const limit = MAX_BYTES[file.type];
    const image = file.type.startsWith("image/");
    if (!limit) {
      errors.push(`${file.name}: only PDF, JPG and PNG files are supported`);
    } else if (file.size > limit) {
      errors.push(`${file.name}: ${(file.size / MB).toFixed(1)} MB exceeds the ${limit / MB} MB limit`);
    } else if (count >= MAX_ATTACHMENTS) {
      errors.push(`${file.name}: only ${MAX_ATTACHMENTS} files can be attached to one message`);
    } else if (image && images >= MAX_IMAGES) {
      errors.push(`${file.name}: only ${MAX_IMAGES} image can be attached to one message`);
    } else {
      accepted.push(file);
      count += 1;
      if (image) images += 1;
    }
  }
  return { accepted, errors };
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string).split(",")[1] ?? "");
    reader.onerror = () => reject(new Error("could not be read"));
    reader.readAsDataURL(file);
  });
}

/** Uploads one file. Throws with a message fit to show beside the file's name. */
export async function uploadFile(file: File): Promise<Attachment> {
  const content = await readAsBase64(file);
  const res = await fetch("/api/v1/files", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify({ name: file.name, mime_type: file.type, content }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body) throw new Error(body?.error?.message ?? `the upload failed (${res.status})`);
  if (body.has_text === false) {
    discardFile(body.id);
    throw new Error("no readable text in this PDF. It may be scanned, password-protected or damaged");
  }
  return { id: body.id, name: body.name, mimeType: body.mime_type, sizeBytes: body.size_bytes };
}

/** Deletes an upload that will not be sent. Best effort: nobody is waiting on it. */
export function discardFile(id: string): void {
  void fetch(`/api/v1/files/${id}`, { method: "DELETE" }).catch(() => {});
}
