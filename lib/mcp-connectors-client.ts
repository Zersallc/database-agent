/** Browser-side calls shared by the two connector screens. */

import { useEffect } from "react";
import { toast } from "sonner";

export async function readApiError(res: Response): Promise<string> {
  const body = await res.json().catch(() => null);
  return body?.message ?? "Something went wrong. Try again.";
}

/** Sends the browser to the connector's sign-in page. It comes back to the screen it left. */
export async function startConnectorSignIn(
  connectorId: string,
  body: { return_to: "settings" | "mapping"; company_id?: string }
): Promise<void> {
  const res = await fetch(`/api/v1/mcp-connectors/${connectorId}/sign-in`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await readApiError(res));
  window.location.assign((await res.json()).authorization_url);
}

/** Says how a sign-in ended, once, and clears it from the address so a reload doesn't repeat it. */
export function useSignInResult(result: string | undefined) {
  useEffect(() => {
    if (!result) return;
    if (result === "connected") toast.success("Connected.", { id: "connector-sign-in" });
    else toast.error("The sign-in didn't finish. Try again.", { id: "connector-sign-in" });
    window.history.replaceState(null, "", window.location.pathname);
  }, [result]);
}
