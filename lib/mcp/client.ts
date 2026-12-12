/** One conversation with one MCP server: list its tools, call one, hang up. */

import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/client";
import { McpAddressError, checkMcpUrl, mcpFetch } from "./fetch";

export const CALL_TIMEOUT_MS = 30_000;
/** The same budget one database result gets in the model's context. */
export const RESULT_CHARS = Number(process.env.AGENT_RESULT_CHARS ?? 12000);

export type McpCredentials = { token?: string; provider?: OAuthClientProvider };

export type McpToolInfo = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  /** What the server claims. Shown to whoever ticks tools; nothing is decided by it. */
  read_only: boolean;
};

export type McpToolResult = { text: string; isError: boolean };

export function createTransport(url: string, { token, provider }: McpCredentials) {
  return new StreamableHTTPClientTransport(checkMcpUrl(url), {
    fetch: mcpFetch,
    ...(provider ? { authProvider: provider } : {}),
    ...(token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}),
  });
}

/** Rejects after the call limit: sign-in discovery inside connect() has no limit of its own. */
async function withinLimit<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new SdkError(SdkErrorCode.RequestTimeout, "Timed out")),
          CALL_TIMEOUT_MS
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function connectMcp(url: string, credentials: McpCredentials) {
  const client = new Client(
    { name: "database-agent", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } }
  );
  const transport = createTransport(url, credentials);
  try {
    await withinLimit(client.connect(transport));
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }

  return {
    async listTools(): Promise<McpToolInfo[]> {
      const { tools } = await withinLimit(client.listTools());
      return tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        input_schema: tool.inputSchema as Record<string, unknown>,
        read_only: tool.annotations?.readOnlyHint === true,
      }));
    },
    async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
      const result = await client.callTool({ name, arguments: args }, { timeout: CALL_TIMEOUT_MS });
      return { text: resultText(result), isError: result.isError === true };
    },
    async close(): Promise<void> {
      await transport.terminateSession().catch(() => {});
      await client.close().catch(() => {});
    },
  };
}

export type McpSession = Awaited<ReturnType<typeof connectMcp>>;

/** A tool's reply as text for the model, cut to size and saying so when it is. */
export function resultText(result: { content?: unknown; structuredContent?: unknown }): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  let text = blocks
    .map((block: { type?: string; text?: string; resource?: { text?: string } }) =>
      block.type === "text" ? block.text ?? "" : block.resource?.text ?? `[${block.type ?? "content"} left out]`
    )
    .join("\n");
  if (!text && result.structuredContent !== undefined) text = JSON.stringify(result.structuredContent);
  if (text.length <= RESULT_CHARS) return text;
  return (
    `${text.slice(0, RESULT_CHARS)}\n\n[Cut off: ${RESULT_CHARS} of ${text.length} characters shown. ` +
    "Ask for fewer rows or columns, or for a count, and do not treat this as the whole result.]"
  );
}

export const needsSignIn = (error: unknown) =>
  error instanceof UnauthorizedError || (error instanceof SdkHttpError && error.status === 401);

/**
 * A failure in one sentence for the reader and the model. Nothing from the
 * server's own error text: that can hold addresses, tokens or instructions.
 */
export function describeMcpFailure(error: unknown): string {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof McpAddressError) return cause.message;
  }
  if (needsSignIn(error)) return "The server did not accept the sign-in or access token.";
  if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) {
    return "The server took too long to answer.";
  }
  if (error instanceof ProtocolError) return "The server refused that request. Check the tool's arguments.";
  return "The server could not be reached, or did not answer as an MCP server.";
}
