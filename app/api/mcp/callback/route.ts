import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { refreshMcpTools, requireMcpConnector } from "@/lib/services/mcp-connectors";
import { RETURN_PATHS, finishSignIn } from "@/lib/services/mcp-sign-in";

export const runtime = "nodejs";

/** Where an MCP server's sign-in page sends the browser back to. */
export async function GET(request: Request) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");

  const result = await finishSignIn(
    session.user.id,
    new URL(request.url).searchParams,
    async (tenantId, connectorId) => (await requireMcpConnector(tenantId, connectorId)).url
  );
  if (result.ok && result.tenantId && result.connectorId) {
    // The first person in brings the tool list with them, every tool switched off.
    const connector = await requireMcpConnector(result.tenantId, result.connectorId);
    if (connector.tools.length === 0) {
      await refreshMcpTools(result.tenantId, result.connectorId, session.user.id).catch(() => {});
    }
  }
  const company = result.returnTo === "mapping" && result.tenantId ? `&company=${encodeURIComponent(result.tenantId)}` : "";
  redirect(`${RETURN_PATHS[result.returnTo]}?tab=connectors&connector=${result.ok ? "connected" : "failed"}${company}`);
}
