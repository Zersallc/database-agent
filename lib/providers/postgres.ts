/**
 * Postgres-backed document, blob and secret stores — METADATA_DRIVER=postgres /
 * BLOB_DRIVER=postgres / SECRET_DRIVER=postgres.
 *
 * Reuses the same medi_merchant database everything else in this app already
 * talks to (see lib/db.ts), rather than adding a second data store
 * technology. Two tables: app_documents (one row per document, JSONB payload
 * — see prisma/schema.prisma) and app_secrets (encrypted key/value, same
 * AES-256-GCM scheme as lib/crypto.ts).
 *
 * Filtering/sorting semantics are written to match MemoryDocumentStore
 * exactly (same `compare()`, same "find the anchor in the full sorted list"
 * cursor logic) rather than reinventing keyset pagination in SQL — at this
 * app's scale (dozens to low hundreds of documents per tenant), fetching the
 * matching set and sorting in JS is simpler and behaviorally identical to
 * the driver this replaces.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import type {
  BlobMetadata,
  BlobStore,
  Collection,
  Doc,
  DocumentStore,
  ListQuery,
  SecretStore,
  Where,
} from "./types";

function compare(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

function whereInput(
  collection: Collection,
  tenantId: string,
  where: Where[] = []
): Prisma.AppDocumentWhereInput {
  return {
    collection,
    tenantId,
    AND: where.map((clause) => ({
      data: { path: [clause.field], equals: clause.equals as Prisma.InputJsonValue },
    })),
  };
}

export class PostgresDocumentStore implements DocumentStore {
  readonly driver = "postgres";

  async get<T extends Doc>(collection: Collection, tenantId: string, id: string): Promise<T | null> {
    const row = await prisma.appDocument.findUnique({
      where: { collection_tenantId_docId: { collection, tenantId, docId: id } },
    });
    return (row?.data as T) ?? null;
  }

  async list<T extends Doc>(collection: Collection, tenantId: string, query: ListQuery): Promise<T[]> {
    const rows = await prisma.appDocument.findMany({
      where: whereInput(collection, tenantId, query.where),
    });

    const direction = query.order === "asc" ? 1 : -1;
    const sorted = rows
      .map((row) => row.data as T)
      .sort((a, b) => {
        const primary = compare(a[query.orderBy], b[query.orderBy]);
        if (primary !== 0) return primary * direction;
        return compare(a.id, b.id) * direction;
      });

    let start = 0;
    if (query.startAfter) {
      const index = sorted.findIndex((doc) => doc.id === query.startAfter!.id);
      start = index === -1 ? sorted.length : index + 1;
    }
    const end = query.limit === undefined ? undefined : start + query.limit;
    return sorted.slice(start, end);
  }

  async count(collection: Collection, tenantId: string, where?: Where[]): Promise<number> {
    return prisma.appDocument.count({ where: whereInput(collection, tenantId, where) });
  }

  async put<T extends Doc>(collection: Collection, tenantId: string, doc: T): Promise<T> {
    await prisma.appDocument.upsert({
      where: { collection_tenantId_docId: { collection, tenantId, docId: doc.id } },
      create: { collection, tenantId, docId: doc.id, data: doc as Prisma.InputJsonValue },
      update: { data: doc as Prisma.InputJsonValue },
    });
    return doc;
  }

  async patch<T extends Doc>(
    collection: Collection,
    tenantId: string,
    id: string,
    changes: Partial<T>
  ): Promise<T | null> {
    const existing = await this.get<T>(collection, tenantId, id);
    if (!existing) return null;
    const next = { ...existing, ...changes, id } as T;
    await prisma.appDocument.update({
      where: { collection_tenantId_docId: { collection, tenantId, docId: id } },
      data: { data: next as Prisma.InputJsonValue },
    });
    return next;
  }

  async delete(collection: Collection, tenantId: string, id: string): Promise<boolean> {
    try {
      await prisma.appDocument.delete({
        where: { collection_tenantId_docId: { collection, tenantId, docId: id } },
      });
      return true;
    } catch {
      return false;
    }
  }

  async deleteWhere(collection: Collection, tenantId: string, where: Where[]): Promise<number> {
    const result = await prisma.appDocument.deleteMany({ where: whereInput(collection, tenantId, where) });
    return result.count;
  }

  async healthy(): Promise<boolean> {
    try {
      await prisma.appDocument.findFirst({ select: { id: true } });
      return true;
    } catch {
      return false;
    }
  }
}

type StoredBlob = { content_type: string; size: number; content_base64: string };

/**
 * Attachment bytes as base64 rows in app_documents, for a deployment with no
 * bucket. shortcut: a file is read whole into memory, so move to gcs or s3 if
 * uploads grow past the MAX_UPLOAD_BYTES default.
 */
export class PostgresBlobStore implements BlobStore {
  readonly driver = "postgres";

  private where(key: string) {
    // Keys start with the tenant; keeping it in its column lets an operator
    // find or purge one tenant's files the way they would any other document.
    return { collection: "blobs", tenantId: key.split("/")[0], docId: key };
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<BlobMetadata> {
    const where = this.where(key);
    const data: StoredBlob = {
      content_type: contentType,
      size: body.byteLength,
      content_base64: Buffer.from(body).toString("base64"),
    };
    await prisma.appDocument.upsert({
      where: { collection_tenantId_docId: where },
      create: { ...where, data },
      update: { data },
    });
    return { key, size: body.byteLength, contentType };
  }

  async get(key: string) {
    const row = await prisma.appDocument.findUnique({
      where: { collection_tenantId_docId: this.where(key) },
    });
    if (!row) return null;
    const data = row.data as StoredBlob;
    return {
      body: new Uint8Array(Buffer.from(data.content_base64, "base64")),
      metadata: { key, size: data.size, contentType: data.content_type },
    };
  }

  async delete(key: string): Promise<void> {
    await prisma.appDocument.deleteMany({ where: this.where(key) });
  }

  /** Nothing to sign: the caller streams through the API instead. */
  async signedUrl(): Promise<string | null> {
    return null;
  }

  async healthy(): Promise<boolean> {
    try {
      await prisma.appDocument.findFirst({ select: { id: true } });
      return true;
    } catch {
      return false;
    }
  }
}

export class PostgresSecretStore implements SecretStore {
  readonly driver = "postgres";

  async write(handle: string, value: string): Promise<void> {
    const valueEnc = encryptSecret(value);
    await prisma.appSecret.upsert({
      where: { handle },
      create: { handle, valueEnc },
      update: { valueEnc },
    });
  }

  async read(handle: string): Promise<string | null> {
    const row = await prisma.appSecret.findUnique({ where: { handle } });
    return row ? decryptSecret(row.valueEnc) : null;
  }

  async delete(handle: string): Promise<void> {
    await prisma.appSecret.delete({ where: { handle } }).catch(() => {});
  }

  async healthy(): Promise<boolean> {
    try {
      await prisma.appSecret.findFirst({ select: { handle: true } });
      return true;
    } catch {
      return false;
    }
  }
}
