import { defineRoute } from "@/lib/api/handler";
import { notFound } from "@/lib/api/errors";
import { requireDeveloperRole } from "@/lib/api/require-developer";
import * as v from "@/lib/api/validate";
import { prisma } from "@/lib/db";
import { recordAuditEvent } from "@/lib/services/audit";
import {
  MCP_AUTH_KINDS,
  createMcpConnector,
  listMcpConnectors,
  serializeMcpConnector,
} from "@/lib/services/mcp-connectors";
import { isSignedIn } from "@/lib/services/mcp-sign-in";

export const runtime = "nodejs";

type Params = { company_id: string };

const CREATE = v.object({
  name: v.string({ min: 1, max: 60 }),
  description: v.optional(v.string({ max: 300 })),
  url: v.string({ min: 1, max: 500 }),
  auth: v.oneOf(MCP_AUTH_KINDS),
  // Write-only. Stored in the secret store, never returned.
  token: v.optional(v.string({ max: 4000 })),
});

/** Developer-only, like media connections: the address typed here is one this server connects to. */
export const GET = defineRoute<Params>({
  scopes: ["connections:read"],
  rateLimit: "read",
  handler: async ({ principal, params }) => {
    await requireDeveloperRole(principal);
    const docs = await listMcpConnectors(params.company_id);
    const data = await Promise.all(
      docs.map(async (doc) => ({
        ...serializeMcpConnector(doc),
        signed_in: doc.auth === "sign_in" && (await isSignedIn(params.company_id, doc.id, principal.userId)),
      }))
    );
    return { body: { data } };
  },
});

export const POST = defineRoute<Params>({
  scopes: ["connections:write"],
  rateLimit: "write",
  idempotent: true,
  handler: async ({ principal, params, body }) => {
    await requireDeveloperRole(principal);
    const company = await prisma.company.findUnique({ where: { id: params.company_id } });
    if (!company) throw notFound("company", params.company_id);
    const doc = await createMcpConnector(params.company_id, v.validate(body, CREATE));
    await recordAuditEvent({
      actor: { id: principal.userId },
      action: "mcp_connector.created",
      targetType: "mcp_connector",
      targetId: doc.id,
      companyId: params.company_id,
      metadata: { name: doc.name, url: doc.url, auth: doc.auth },
    });
    return { status: 201, body: serializeMcpConnector(doc) };
  },
});
