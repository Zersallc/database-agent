import { defineRoute } from "@/lib/api/handler";
import { listMcpConnectors } from "@/lib/services/mcp-connectors";
import { isSignedIn } from "@/lib/services/mcp-sign-in";

export const runtime = "nodejs";

/** The caller's company's connectors, and whether the caller has connected each. No address or tools. */
export const GET = defineRoute({
  scopes: ["connections:read"],
  rateLimit: "read",
  handler: async ({ principal }) => {
    const docs = (await listMcpConnectors(principal.tenantId)).filter((doc) => doc.enabled);
    const data = await Promise.all(
      docs.map(async (doc) => ({
        id: doc.id,
        object: doc.object,
        name: doc.name,
        description: doc.description,
        needs_sign_in: doc.auth === "sign_in",
        signed_in:
          doc.auth === "sign_in" &&
          principal.apiKeyId === null &&
          (await isSignedIn(principal.tenantId, doc.id, principal.userId)),
      }))
    );
    return { body: { data } };
  },
});
