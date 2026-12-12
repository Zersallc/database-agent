"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { readApiError, startConnectorSignIn, useSignInResult } from "@/lib/mcp-connectors-client";

type Connector = {
  id: string;
  name: string;
  description: string | null;
  needs_sign_in: boolean;
  signed_in: boolean;
};

/** Where each person connects their own account to the connectors their company has. */
export function ConnectorsSection({ signInResult }: { signInResult?: string }) {
  const [connectors, setConnectors] = useState<Connector[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  useSignInResult(signInResult);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/v1/mcp-connectors")
      .then(async (res) => {
        if (!res.ok) throw new Error(await readApiError(res));
        return res.json();
      })
      .then((body) => {
        if (cancelled) return;
        setConnectors(body.data);
        setError(null);
      })
      .catch((cause: Error) => {
        if (!cancelled) setError(cause.message);
      });
    return () => {
      cancelled = true;
    };
  }, [reload]);

  async function connect(connector: Connector) {
    setBusyId(connector.id);
    try {
      await startConnectorSignIn(connector.id, { return_to: "settings" });
    } catch (cause) {
      toast.error((cause as Error).message);
      setBusyId(null);
    }
  }

  async function disconnect(connector: Connector) {
    setBusyId(connector.id);
    try {
      const res = await fetch(`/api/v1/mcp-connectors/${connector.id}/sign-in`, { method: "DELETE" });
      if (!res.ok) throw new Error(await readApiError(res));
      toast.success(`${connector.name} disconnected.`);
      setReload((n) => n + 1);
    } catch (cause) {
      toast.error((cause as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Connectors</CardTitle>
        <CardDescription>
          Outside services the AI can read from when you ask. Answers are saved in the chat, and
          everyone at your company can open every chat.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {error ? (
          <div role="alert" className="flex items-center justify-between gap-3 text-sm text-destructive">
            <span>{error}</span>
            <Button variant="outline" size="sm" onClick={() => setReload((n) => n + 1)}>
              Try again
            </Button>
          </div>
        ) : connectors === null ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : connectors.length === 0 ? (
          <p className="text-sm text-muted-foreground">Your company has no connectors yet.</p>
        ) : (
          connectors.map((connector) => (
            <div
              key={connector.id}
              className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2"
            >
              <div className="min-w-0">
                <p className="font-medium">{connector.name}</p>
                {connector.description && (
                  <p className="text-xs text-muted-foreground">{connector.description}</p>
                )}
              </div>
              {!connector.needs_sign_in ? (
                <Badge variant="outline">Ready</Badge>
              ) : connector.signed_in ? (
                <div className="flex shrink-0 items-center gap-2">
                  <Badge variant="outline">Connected</Badge>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busyId !== null}
                    onClick={() => disconnect(connector)}
                  >
                    Disconnect
                  </Button>
                </div>
              ) : (
                <Button size="sm" disabled={busyId !== null} onClick={() => connect(connector)}>
                  {busyId === connector.id ? "Opening…" : "Connect"}
                </Button>
              )}
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}
