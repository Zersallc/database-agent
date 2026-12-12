/**
 * MCP connectors: outside services a company's agent may call tools on.
 *
 * A connector belongs to a company and a Developer sets it up. What the agent
 * may call is a list the Developer ticked, stored here with each tool's
 * description as it read at the time: a server that later rewrites a tool gets
 * nothing until someone refreshes the list, and a tool whose definition changed
 * comes back unticked.
 *
 * Who the server thinks is asking depends on `auth`:
 * - "none" and "token": the whole company shares one identity.
 * - "sign_in": each person signs in themselves, and a run uses the sign-in of
 *   whoever asked, never anyone else's. The server then decides what that
 *   person may see. See ./mcp-sign-in.
 */

import { ApiError, notFound } from "@/lib/api/errors";
import { newId } from "@/lib/api/ids";
import { hintFor } from "@/lib/crypto";
import type { AgentConnector } from "@/lib/agent/connectors";
import {
  connectMcp,
  describeMcpFailure,
  needsSignIn,
  type McpCredentials,
  type McpSession,
  type McpToolInfo,
} from "@/lib/mcp/client";
import { McpAddressError, checkMcpUrl } from "@/lib/mcp/fetch";
import { stores } from "@/lib/providers";
import { deleteSignIns, isSignedIn, signInProvider } from "./mcp-sign-in";

/** Tools one company's agent may be offered in all. Every one costs context on every question. */
export const MAX_ENABLED_TOOLS = 20;
const MAX_LISTED_TOOLS = 200;
/** Characters of one tool's input schema. A bigger one would crowd out the question. */
const MAX_SCHEMA_CHARS = 8000;

export const MCP_AUTH_KINDS = ["none", "token", "sign_in"] as const;
export type McpAuthKind = (typeof MCP_AUTH_KINDS)[number];

export type McpConnectorTool = McpToolInfo & { enabled: boolean };

export type McpConnectorDoc = {
  id: string;
  object: "mcp_connector";
  name: string;
  description: string | null;
  url: string;
  auth: McpAuthKind;
  enabled: boolean;
  tools: McpConnectorTool[];
  tools_checked_at: string | null;
  /** Points at the secret store. Never leaves this module. */
  credential_handle: string | null;
  token_hint: string | null;
  created_at: string;
  updated_at: string;
};

export function serializeMcpConnector(doc: McpConnectorDoc) {
  return {
    id: doc.id,
    object: doc.object,
    name: doc.name,
    description: doc.description,
    url: doc.url,
    auth: doc.auth,
    enabled: doc.enabled,
    tools: doc.tools.map(({ name, description, read_only, enabled }) => ({ name, description, read_only, enabled })),
    tools_checked_at: doc.tools_checked_at,
    token_hint: doc.token_hint,
    created_at: doc.created_at,
    updated_at: doc.updated_at,
  };
}

// shortcut: not paginated, a company has a handful; page it if that ever stops being true.
export async function listMcpConnectors(tenantId: string): Promise<McpConnectorDoc[]> {
  return stores().documents.list<McpConnectorDoc>("mcp_connectors", tenantId, {
    orderBy: "created_at",
    order: "asc",
  });
}

export async function requireMcpConnector(tenantId: string, id: string): Promise<McpConnectorDoc> {
  const doc = await stores().documents.get<McpConnectorDoc>("mcp_connectors", tenantId, id);
  if (!doc) throw notFound("connector", id);
  return doc;
}

const invalid = (path: string, message: string) =>
  new ApiError("validation_failed", message, { details: { fields: [{ path, issue: message }] } });

async function requireFreeName(tenantId: string, name: string, exceptId?: string) {
  const taken = (await listMcpConnectors(tenantId)).some(
    (doc) => doc.id !== exceptId && doc.name.toLowerCase() === name.toLowerCase()
  );
  if (taken) throw invalid("name", "This company already has a connector with that name.");
}

const tokenHandle = (id: string) => `mcp-token-${id}`;

export async function createMcpConnector(
  tenantId: string,
  input: { name: string; description?: string; url: string; auth: McpAuthKind; token?: string }
): Promise<McpConnectorDoc> {
  const name = input.name.trim();
  if (!name) throw invalid("name", "Give the connector a name.");
  await requireFreeName(tenantId, name);
  let url: string;
  try {
    url = checkMcpUrl(input.url.trim()).href;
  } catch (error) {
    throw invalid("url", error instanceof McpAddressError ? error.message : "That address can't be used.");
  }
  const token = input.token?.trim();
  if (input.auth === "token" && !token) throw invalid("token", "Enter the access token.");

  const id = newId("mcpConnector");
  const now = new Date().toISOString();
  const usesToken = input.auth === "token" && token;
  if (usesToken) await stores().secrets.write(tokenHandle(id), token);

  return stores().documents.put<McpConnectorDoc>("mcp_connectors", tenantId, {
    id,
    object: "mcp_connector",
    name,
    description: input.description?.trim() || null,
    url,
    auth: input.auth,
    enabled: true,
    tools: [],
    tools_checked_at: null,
    credential_handle: usesToken ? tokenHandle(id) : null,
    token_hint: usesToken ? hintFor(token) : null,
    created_at: now,
    updated_at: now,
  });
}

/** The address and sign-in type are fixed: a saved token must never be sent somewhere new. */
export async function updateMcpConnector(
  tenantId: string,
  id: string,
  input: { name?: string; description?: string; enabled?: boolean; token?: string; enabled_tools?: string[] }
): Promise<McpConnectorDoc> {
  const existing = await requireMcpConnector(tenantId, id);
  const changes: Partial<McpConnectorDoc> = { updated_at: new Date().toISOString() };

  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) throw invalid("name", "Give the connector a name.");
    await requireFreeName(tenantId, name, id);
    changes.name = name;
  }
  if (input.description !== undefined) changes.description = input.description.trim() || null;
  if (input.enabled !== undefined) changes.enabled = input.enabled;
  if (input.enabled_tools !== undefined) {
    const wanted = new Set(input.enabled_tools);
    for (const name of wanted) {
      if (!existing.tools.some((tool) => tool.name === name)) {
        throw invalid("enabled_tools", `This connector has no tool named ${JSON.stringify(name)}.`);
      }
    }
    changes.tools = existing.tools.map((tool) => ({ ...tool, enabled: wanted.has(tool.name) }));
  }

  if (input.enabled || input.enabled_tools !== undefined) {
    const all = (await listMcpConnectors(tenantId)).map((doc) => (doc.id === id ? { ...doc, ...changes } : doc));
    const offered = all.filter((doc) => doc.enabled).flatMap((doc) => doc.tools).filter((tool) => tool.enabled);
    if (offered.length > MAX_ENABLED_TOOLS) {
      throw invalid(
        "enabled_tools",
        `A company can have ${MAX_ENABLED_TOOLS} connector tools switched on in all; this would make ${offered.length}.`
      );
    }
  }

  if (input.token !== undefined) {
    const token = input.token.trim();
    if (existing.auth !== "token") throw invalid("token", "This connector does not use an access token.");
    if (!token) throw invalid("token", "Enter the access token.");
    await stores().secrets.write(tokenHandle(id), token);
    changes.token_hint = hintFor(token);
  }

  return (
    (await stores().documents.patch<McpConnectorDoc>("mcp_connectors", tenantId, id, changes)) ?? existing
  );
}

export async function deleteMcpConnector(tenantId: string, id: string): Promise<McpConnectorDoc | null> {
  const existing = await stores().documents.get<McpConnectorDoc>("mcp_connectors", tenantId, id);
  if (!existing) return null;
  await deleteSignIns(tenantId, { connectorId: id });
  if (existing.credential_handle) await stores().secrets.delete(existing.credential_handle);
  await stores().documents.delete("mcp_connectors", tenantId, id);
  return existing;
}

async function credentialsFor(doc: McpConnectorDoc, userId: string): Promise<McpCredentials> {
  if (doc.auth === "sign_in") return { provider: await signInProvider(doc.id, userId) };
  if (doc.auth === "none") return {};
  return { token: (doc.credential_handle && (await stores().secrets.read(doc.credential_handle))) || undefined };
}

/**
 * Connects one at a time per person and connector. Connecting may renew a
 * sign-in, and a renewal code works once, so two questions sent together would
 * otherwise sign the person out.
 * shortcut: this queue is per process; with several instances it needs a shared lock.
 */
const connecting = new Map<string, Promise<unknown>>();

async function connect(doc: McpConnectorDoc, userId: string): Promise<McpSession> {
  const open = async () => connectMcp(doc.url, await credentialsFor(doc, userId));
  if (doc.auth !== "sign_in") return open();
  const key = `${doc.id}:${userId}`;
  const next = (connecting.get(key) ?? Promise.resolve()).catch(() => {}).then(open);
  connecting.set(key, next);
  try {
    return await next;
  } finally {
    if (connecting.get(key) === next) connecting.delete(key);
  }
}

/** Reads the server's tool list, as `userId`. New and changed tools come back switched off. */
export async function refreshMcpTools(tenantId: string, id: string, userId: string): Promise<McpConnectorDoc> {
  const doc = await requireMcpConnector(tenantId, id);
  if (doc.auth === "sign_in" && !(await isSignedIn(tenantId, id, userId))) {
    throw new ApiError("resource_conflict", "Sign in to this connector first, then load its tools.");
  }
  let listed: McpToolInfo[];
  try {
    const session = await connect(doc, userId);
    try {
      listed = await session.listTools();
    } finally {
      await session.close();
    }
  } catch (error) {
    console.error("[mcp] could not list tools", id, error);
    if (doc.auth === "sign_in" && needsSignIn(error)) await deleteSignIns(tenantId, { connectorId: id, userId });
    throw new ApiError("provider_unavailable", describeMcpFailure(error));
  }

  const tools = listed
    .filter((tool) => JSON.stringify(tool.input_schema).length <= MAX_SCHEMA_CHARS)
    .slice(0, MAX_LISTED_TOOLS)
    .map((tool): McpConnectorTool => {
      const before = doc.tools.find((old) => old.name === tool.name);
      const unchanged =
        before !== undefined &&
        before.description === tool.description &&
        before.read_only === tool.read_only &&
        canonical(before.input_schema) === canonical(tool.input_schema);
      return { ...tool, enabled: unchanged && before.enabled };
    });
  const now = new Date().toISOString();
  return (
    (await stores().documents.patch<McpConnectorDoc>("mcp_connectors", tenantId, id, {
      tools,
      tools_checked_at: now,
      updated_at: now,
    })) ?? doc
  );
}

/** JSON with sorted keys: Postgres does not keep the order they were written in. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item
  );
}

/**
 * The connectors one run may use. `signedInUser` is null when no person is
 * behind the request (an API key): connectors that act as a person are then
 * left out, so a key can never borrow the sign-in of whoever created it.
 */
export async function resolveConnectors(
  tenantId: string,
  signedInUser: string | null
): Promise<{ connectors: AgentConnector[]; close: () => Promise<void> }> {
  const docs = (await listMcpConnectors(tenantId)).filter(
    (doc) => doc.enabled && doc.tools.some((tool) => tool.enabled) && (doc.auth !== "sign_in" || signedInUser)
  );
  const sessions: Promise<McpSession>[] = [];

  const connectors = await Promise.all(
    docs.map(async (doc): Promise<AgentConnector> => {
      const ready = doc.auth !== "sign_in" || (await isSignedIn(tenantId, doc.id, signedInUser!));
      // Opened by the first call and kept for the run; most runs never need it.
      let session: Promise<McpSession> | null = null;
      return {
        name: doc.name,
        description: doc.description,
        needsSignIn: !ready,
        tools: doc.tools
          .filter((tool) => tool.enabled)
          .map(({ name, description, input_schema }) => ({ name, description, parameters: input_schema })),
        call: async (tool, args) => {
          try {
            if (!session) sessions.push((session = connect(doc, signedInUser ?? "")));
            return await (await session).callTool(tool, args);
          } catch (error) {
            console.error("[mcp] tool call failed", doc.id, tool, error);
            session = null;
            if (doc.auth === "sign_in" && needsSignIn(error)) {
              await deleteSignIns(tenantId, { connectorId: doc.id, userId: signedInUser! });
              throw new Error("This sign-in has ended. Connect again under Settings → Connectors.");
            }
            throw new Error(describeMcpFailure(error));
          }
        },
      };
    })
  );

  return {
    connectors,
    close: async () => {
      await Promise.all(sessions.map((session) => session.then((open) => open.close()).catch(() => {})));
    },
  };
}
