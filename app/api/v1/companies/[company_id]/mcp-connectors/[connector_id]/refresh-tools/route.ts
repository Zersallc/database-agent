import { defineRoute } from "@/lib/api/handler";
import { requireDeveloperRole } from "@/lib/api/require-developer";
import { refreshMcpTools, serializeMcpConnector } from "@/lib/services/mcp-connectors";

export const runtime = "nodejs";

/** Connects to the server and reads its tools. Doubles as the connection test. */
export const POST = defineRoute<{ company_id: string; connector_id: string }>({
  scopes: ["connections:write"],
  rateLimit: "write",
  handler: async ({ principal, params }) => {
    await requireDeveloperRole(principal);
    const doc = await refreshMcpTools(params.company_id, params.connector_id, principal.userId);
    return { body: serializeMcpConnector(doc) };
  },
});
