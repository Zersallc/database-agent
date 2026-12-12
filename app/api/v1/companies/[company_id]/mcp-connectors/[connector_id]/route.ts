import { defineRoute } from "@/lib/api/handler";
import { requireDeveloperRole } from "@/lib/api/require-developer";
import * as v from "@/lib/api/validate";
import { recordAuditEvent } from "@/lib/services/audit";
import { deleteMcpConnector, serializeMcpConnector, updateMcpConnector } from "@/lib/services/mcp-connectors";

export const runtime = "nodejs";

type Params = { company_id: string; connector_id: string };

const UPDATE = v.object({
  name: v.optional(v.string({ min: 1, max: 60 })),
  description: v.optional(v.string({ max: 300 })),
  enabled: v.optional(v.boolean()),
  token: v.optional(v.string({ max: 4000 })),
  /** The whole list of tools the agent may use; any tool not named is switched off. */
  enabled_tools: v.optional(v.array(v.string({ max: 200 }), { max: 200 })),
});

export const PATCH = defineRoute<Params>({
  scopes: ["connections:write"],
  rateLimit: "write",
  handler: async ({ principal, params, body }) => {
    await requireDeveloperRole(principal);
    const input = v.validate(body, UPDATE);
    const doc = await updateMcpConnector(params.company_id, params.connector_id, input);
    await recordAuditEvent({
      actor: { id: principal.userId },
      action: "mcp_connector.updated",
      targetType: "mcp_connector",
      targetId: doc.id,
      companyId: params.company_id,
      metadata: {
        name: doc.name,
        enabled: doc.enabled,
        tools: doc.tools.filter((tool) => tool.enabled).map((tool) => tool.name),
        token_replaced: input.token !== undefined,
      },
    });
    return { body: serializeMcpConnector(doc) };
  },
});

/** Also deletes the saved token and everyone's sign-in to it. 204 for an absent one, like every other delete. */
export const DELETE = defineRoute<Params>({
  scopes: ["connections:write"],
  rateLimit: "write",
  handler: async ({ principal, params }) => {
    await requireDeveloperRole(principal);
    const doc = await deleteMcpConnector(params.company_id, params.connector_id);
    if (doc) {
      await recordAuditEvent({
        actor: { id: principal.userId },
        action: "mcp_connector.deleted",
        targetType: "mcp_connector",
        targetId: doc.id,
        companyId: params.company_id,
        metadata: { name: doc.name },
      });
    }
    return { status: 204 };
  },
});
