/**
 * One person's sign-in to one connector.
 *
 * Tokens live in the secret store (encrypted) under the connector and the
 * person. `mcp_sign_ins` holds only who is signed in to what, so a connector or
 * a person can be removed along with every token that belongs to them.
 */

import { randomBytes } from "node:crypto";
import type {
  OAuthClientProvider,
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import { ApiError } from "@/lib/api/errors";
import { connectMcp, createTransport, describeMcpFailure } from "@/lib/mcp/client";
import { stores } from "@/lib/providers";

const PENDING_MS = 10 * 60 * 1000;

/** Where the browser goes afterwards. A fixed set, so a link can't send anyone elsewhere. */
export const RETURN_PATHS = { settings: "/settings", mapping: "/database-mapping" } as const;
export type ReturnTo = keyof typeof RETURN_PATHS;

type Saved = {
  redirect_url: string;
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  discovery?: OAuthDiscoveryState;
};
type Pending = Saved & {
  state: string;
  verifier?: string;
  tenant_id: string;
  connector_id: string;
  return_to: ReturnTo;
  expires_at: number;
};
type SignInDoc = { id: string; connector_id: string; user_id: string; created_at: string };

const tokensHandle = (connectorId: string, userId: string) => `mcp-user-${connectorId}-${userId}`;
/** One sign-in in progress per person: starting another replaces it. */
const pendingHandle = (userId: string) => `mcp-pending-${userId}`;
const signInId = (connectorId: string, userId: string) => `${connectorId}:${userId}`;

async function readSecret<T>(handle: string): Promise<T | null> {
  const raw = await stores().secrets.read(handle);
  return raw ? (JSON.parse(raw) as T) : null;
}

/** What the MCP library reads and writes while it signs someone in or renews a token. */
function providerFor(saved: Saved, save: () => Promise<void>, onRedirect: (url: URL) => void): OAuthClientProvider {
  const pending = saved as Partial<Pending>;
  return {
    redirectUrl: saved.redirect_url,
    clientMetadata: {
      client_name: "Sys.Lab Database Agent",
      redirect_uris: [saved.redirect_url],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    state: () => pending.state ?? "",
    clientInformation: () => saved.client,
    saveClientInformation: (client) => {
      saved.client = client;
      return save();
    },
    tokens: () => saved.tokens,
    saveTokens: (tokens) => {
      saved.tokens = tokens;
      return save();
    },
    saveCodeVerifier: (verifier) => {
      pending.verifier = verifier;
      return save();
    },
    codeVerifier: () => pending.verifier ?? "",
    saveDiscoveryState: (discovery) => {
      saved.discovery = discovery;
      return save();
    },
    discoveryState: () => saved.discovery,
    invalidateCredentials: (scope) => {
      if (scope === "all" || scope === "client") delete saved.client;
      if (scope === "all" || scope === "tokens") delete saved.tokens;
      if (scope === "all" || scope === "discovery") delete saved.discovery;
      if (scope === "all" || scope === "verifier") delete pending.verifier;
      return save();
    },
    redirectToAuthorization: onRedirect,
  };
}

export async function isSignedIn(tenantId: string, connectorId: string, userId: string): Promise<boolean> {
  return Boolean(
    await stores().documents.get<SignInDoc>("mcp_sign_ins", tenantId, signInId(connectorId, userId))
  );
}

/** The saved sign-in, for a run. When it can't be renewed the library throws rather than redirecting. */
export async function signInProvider(connectorId: string, userId: string): Promise<OAuthClientProvider> {
  const handle = tokensHandle(connectorId, userId);
  const saved = (await readSecret<Saved>(handle)) ?? { redirect_url: "https://localhost/" };
  const save = async () => {
    if (saved.tokens) await stores().secrets.write(handle, JSON.stringify(saved));
  };
  return providerFor(saved, save, () => {});
}

/** Starts a sign-in and returns the page to send the person's browser to. */
export async function startSignIn(params: {
  tenantId: string;
  connector: { id: string; url: string };
  userId: string;
  origin: string;
  returnTo: ReturnTo;
}): Promise<string> {
  const pending: Pending = {
    redirect_url: `${params.origin}/api/mcp/callback`,
    state: randomBytes(32).toString("base64url"),
    tenant_id: params.tenantId,
    connector_id: params.connector.id,
    return_to: params.returnTo,
    expires_at: Date.now() + PENDING_MS,
  };
  let target: URL | null = null;
  const save = () => stores().secrets.write(pendingHandle(params.userId), JSON.stringify(pending));
  const provider = providerFor(pending, save, (url) => {
    target = url;
  });

  try {
    const session = await connectMcp(params.connector.url, { provider });
    await session.close();
  } catch (error) {
    if (!target) {
      console.error("[mcp] could not start sign-in", params.connector.id, error);
      throw new ApiError("provider_unavailable", describeMcpFailure(error));
    }
  }
  const signInPage = target as URL | null;
  if (!signInPage) {
    throw new ApiError("provider_unavailable", "This server did not ask anyone to sign in.");
  }
  // The server chose this address and a browser is about to open it.
  if (signInPage.protocol !== "https:" && signInPage.protocol !== "http:") {
    throw new ApiError("provider_unavailable", "This server gave a sign-in address that can't be opened.");
  }
  return signInPage.href;
}

/**
 * Finishes the sign-in `userId` started. The state must be the one handed out
 * to this person, so a link made by someone else can't attach their account
 * here, and it works once.
 */
export async function finishSignIn(
  userId: string,
  query: URLSearchParams,
  urlOf: (tenantId: string, connectorId: string) => Promise<string>
): Promise<{ ok: boolean; returnTo: ReturnTo; tenantId?: string; connectorId?: string }> {
  const pending = await readSecret<Pending>(pendingHandle(userId));
  if (!pending || query.get("state") !== pending.state) return { ok: false, returnTo: "settings" };
  await stores().secrets.delete(pendingHandle(userId));
  const failed = { ok: false, returnTo: pending.return_to };
  if (pending.expires_at < Date.now() || !query.get("code")) return failed;

  const { tenant_id: tenantId, connector_id: connectorId } = pending;
  try {
    const transport = createTransport(await urlOf(tenantId, connectorId), {
      provider: providerFor(pending, async () => {}, () => {}),
    });
    await transport.finishAuth(query);
  } catch (error) {
    console.error("[mcp] could not finish sign-in", connectorId, error);
    return failed;
  }
  if (!pending.tokens) return failed;

  const saved: Saved = {
    redirect_url: pending.redirect_url,
    client: pending.client,
    tokens: pending.tokens,
    discovery: pending.discovery,
  };
  await stores().secrets.write(tokensHandle(connectorId, userId), JSON.stringify(saved));
  await stores().documents.put<SignInDoc>("mcp_sign_ins", tenantId, {
    id: signInId(connectorId, userId),
    connector_id: connectorId,
    user_id: userId,
    created_at: new Date().toISOString(),
  });
  return { ok: true, returnTo: pending.return_to, tenantId, connectorId };
}

/**
 * Forgets sign-ins: one person's, or everyone's on a connector, or all of a person's.
 * shortcut: the tokens are deleted here but not revoked at the server, where they run out by themselves.
 */
export async function deleteSignIns(
  tenantId: string,
  match: { connectorId?: string; userId?: string }
): Promise<void> {
  const docs = await stores().documents.list<SignInDoc>("mcp_sign_ins", tenantId, {
    where: [
      ...(match.connectorId ? [{ field: "connector_id", equals: match.connectorId }] : []),
      ...(match.userId ? [{ field: "user_id", equals: match.userId }] : []),
    ],
    orderBy: "created_at",
    order: "asc",
  });
  for (const doc of docs) {
    await stores().secrets.delete(tokensHandle(doc.connector_id, doc.user_id));
    await stores().documents.delete("mcp_sign_ins", tenantId, doc.id);
  }
}
