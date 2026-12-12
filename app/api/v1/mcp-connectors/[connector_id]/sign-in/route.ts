import { ApiError } from "@/lib/api/errors";
import type { Principal } from "@/lib/api/auth";
import { defineRoute } from "@/lib/api/handler";
import { requireDeveloperRole } from "@/lib/api/require-developer";
import * as v from "@/lib/api/validate";
import { requireMcpConnector } from "@/lib/services/mcp-connectors";
import { deleteSignIns, startSignIn } from "@/lib/services/mcp-sign-in";

export const runtime = "nodejs";

type Params = { connector_id: string };

const START = v.object({
  /** A Developer setting up another company's connector names the company. */
  company_id: v.optional(v.string({ max: 200 })),
  return_to: v.withDefault(v.oneOf(["settings", "mapping"]), "settings"),
});

function requirePerson(principal: Principal) {
  if (principal.apiKeyId !== null) {
    throw new ApiError("insufficient_role", "Only a signed-in person can connect an account, not an API key.");
  }
}

/** This app's address as the browser knows it: behind the tunnel, request.url is the container's own. */
function publicOrigin(request: Request): string {
  const configured = process.env.AUTH_URL ?? process.env.NEXTAUTH_URL;
  if (configured) return new URL(configured).origin;
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  const protocol = request.headers.get("x-forwarded-proto") ?? new URL(request.url).protocol.replace(":", "");
  return new URL(`${protocol}://${host}`).origin;
}

export const POST = defineRoute<Params>({
  scopes: ["runs:write"],
  rateLimit: "write",
  handler: async ({ principal, params, body, request }) => {
    requirePerson(principal);
    const input = v.validate(body, START);
    const tenantId = input.company_id ?? principal.tenantId;
    if (tenantId !== principal.tenantId) await requireDeveloperRole(principal);
    const connector = await requireMcpConnector(tenantId, params.connector_id);
    if (connector.auth !== "sign_in") {
      throw new ApiError("invalid_request", "This connector does not need anyone to sign in.");
    }
    const url = await startSignIn({
      tenantId,
      connector,
      userId: principal.userId,
      origin: publicOrigin(request),
      returnTo: input.return_to,
    });
    return { body: { authorization_url: url } };
  },
});

/** Forgets the caller's own sign-in. Never anyone else's. */
export const DELETE = defineRoute<Params>({
  scopes: ["runs:write"],
  rateLimit: "write",
  handler: async ({ principal, params }) => {
    requirePerson(principal);
    await deleteSignIns(principal.tenantId, { connectorId: params.connector_id, userId: principal.userId });
    return { status: 204 };
  },
});
