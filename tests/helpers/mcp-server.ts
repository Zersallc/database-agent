/** A small MCP server on 127.0.0.1, with its own sign-in pages, for tests. */

import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

type Tool = { name: string; description?: string; inputSchema: object; annotations?: object };

async function read(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += chunk;
  return body;
}

export async function startMcpServer(options: { auth: "none" | "token" | "sign_in" }) {
  const state = {
    tools: [
      {
        name: "count_rows",
        description: "Count rows.",
        inputSchema: { type: "object", properties: { app: { type: "string" } }, required: ["app"] },
        annotations: { readOnlyHint: true },
      },
      { name: "delete_row", description: "Delete a row.", inputSchema: { type: "object", properties: {} } },
    ] as Tool[],
    /** Replies to a tool call, given who is asking. */
    reply: (person: string | null, name: string, args: unknown): object => ({
      content: [{ type: "text", text: JSON.stringify({ person, name, args, total: 4127 }) }],
    }),
    /** Access token → person. A token missing from here is refused. */
    access: new Map<string, string>([["company-token", "company"]]),
    refresh: new Map<string, string>(),
    codes: new Map<string, { person: string; challenge: string }>(),
    /** Who the sign-in page signs in next. */
    person: "ana@example.test",
    refreshes: 0,
    calls: [] as { person: string | null; name: string }[],
  };

  const issue = (person: string) => {
    const tokens = { access: randomUUID(), refresh: randomUUID() };
    state.access.set(tokens.access, person);
    state.refresh.set(tokens.refresh, person);
    return { access_token: tokens.access, refresh_token: tokens.refresh, token_type: "Bearer", expires_in: 3600 };
  };

  const server = createServer(async (request, response) => {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = new URL(request.url!, origin);
    const send = (status: number, body?: object, headers: Record<string, string> = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(body ? JSON.stringify(body) : undefined);
    };

    if (options.auth === "sign_in") {
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        return send(200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return send(200, {
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/register") {
        return send(201, { ...JSON.parse(await read(request)), client_id: randomUUID() });
      }
      if (url.pathname === "/authorize") {
        const code = randomUUID();
        state.codes.set(code, { person: state.person, challenge: url.searchParams.get("code_challenge")! });
        const back = new URL(url.searchParams.get("redirect_uri")!);
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state")!);
        return send(302, undefined, { location: back.href });
      }
      if (url.pathname === "/token") {
        const form = new URLSearchParams(await read(request));
        if (form.get("grant_type") === "refresh_token") {
          const person = state.refresh.get(form.get("refresh_token")!);
          // Works once, as on the real server.
          state.refresh.delete(form.get("refresh_token")!);
          if (!person) return send(400, { error: "invalid_grant" });
          state.refreshes += 1;
          return send(200, issue(person));
        }
        const code = state.codes.get(form.get("code")!);
        const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (!code || code.challenge !== challenge) return send(400, { error: "invalid_grant" });
        state.codes.delete(form.get("code")!);
        return send(200, issue(code.person));
      }
    }

    if (url.pathname !== "/mcp") return send(404);
    const token = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
    const person = state.access.get(token) ?? null;
    if (options.auth !== "none" && !person) {
      return send(401, undefined, {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      });
    }
    if (request.method !== "POST") return send(405);

    const message = JSON.parse(await read(request));
    if (message.id === undefined) return send(202);
    const result = (body: object) => send(200, { jsonrpc: "2.0", id: message.id, result: body });
    if (message.method === "initialize") {
      return result({
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "test", version: "1" },
      });
    }
    if (message.method === "tools/list") return result({ tools: state.tools });
    if (message.method === "tools/call") {
      state.calls.push({ person, name: message.params.name });
      return result(state.reply(person, message.params.name, message.params.arguments));
    }
    send(200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    state,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
