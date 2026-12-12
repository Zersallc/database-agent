"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { PencilIcon, PlusIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { readApiError, startConnectorSignIn, useSignInResult } from "@/lib/mcp-connectors-client";

type Company = { id: string; name: string };
type Tool = { name: string; description: string; read_only: boolean; enabled: boolean };
type Auth = "none" | "token" | "sign_in";
type Connector = {
  id: string;
  name: string;
  description: string | null;
  url: string;
  auth: Auth;
  enabled: boolean;
  tools: Tool[];
  token_hint: string | null;
  signed_in: boolean;
};

const AUTH_LABELS: Record<Auth, string> = {
  sign_in: "Each person signs in",
  token: "One access token for the company",
  none: "No sign-in",
};

const EMPTY = { name: "", description: "", url: "", auth: "sign_in" as Auth, token: "" };

/**
 * Where a Developer sets up a company's MCP connectors. Every request goes to a
 * route that checks the Developer role itself; hiding this tab is only tidiness.
 */
export function ConnectorsSetupSection({
  companies,
  initialCompanyId = "",
  signInResult,
}: {
  companies: Company[];
  initialCompanyId?: string;
  signInResult?: string;
}) {
  const [companyId, setCompanyId] = useState(initialCompanyId);
  const [loaded, setLoaded] = useState<{ companyId: string; connectors: Connector[]; error: string | null } | null>(
    null
  );
  const [reload, setReload] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [form, setForm] = useState<(typeof EMPTY & { id: string | null; requestKey: string }) | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Connector | null>(null);
  useSignInResult(signInResult);

  const base = `/api/v1/companies/${encodeURIComponent(companyId)}/mcp-connectors`;
  const refresh = () => setReload((n) => n + 1);

  useEffect(() => {
    if (!companyId) return;
    let cancelled = false;
    fetch(`/api/v1/companies/${encodeURIComponent(companyId)}/mcp-connectors`)
      .then(async (res) => {
        if (!res.ok) throw new Error(await readApiError(res));
        return res.json();
      })
      .then((body) => {
        if (!cancelled) setLoaded({ companyId, connectors: body.data, error: null });
      })
      .catch((cause: Error) => {
        if (!cancelled) setLoaded({ companyId, connectors: [], error: cause.message });
      });
    return () => {
      cancelled = true;
    };
  }, [companyId, reload]);

  const current = loaded?.companyId === companyId ? loaded : null;

  /** One change to one connector: send it, say what went wrong, reload what is now true. */
  async function act(id: string, path: string, init: RequestInit, done?: string) {
    setBusyId(id);
    try {
      const res = await fetch(`${base}/${id}${path}`, {
        ...init,
        headers: { "Content-Type": "application/json" },
      });
      if (!res.ok) throw new Error(await readApiError(res));
      if (done) toast.success(done);
    } catch (cause) {
      toast.error((cause as Error).message);
    } finally {
      setBusyId(null);
      refresh();
    }
  }

  const patch = (id: string, body: object, done?: string) =>
    act(id, "", { method: "PATCH", body: JSON.stringify(body) }, done);

  function setTool(connector: Connector, tool: Tool, enabled: boolean) {
    const names = connector.tools.filter((t) => (t.name === tool.name ? enabled : t.enabled)).map((t) => t.name);
    return patch(connector.id, { enabled_tools: names });
  }

  async function signIn(connector: Connector) {
    setBusyId(connector.id);
    try {
      await startConnectorSignIn(connector.id, { return_to: "mapping", company_id: companyId });
    } catch (cause) {
      toast.error((cause as Error).message);
      setBusyId(null);
    }
  }

  async function save() {
    if (!form) return;
    setFormError(null);
    setSaving(true);
    const { id, requestKey, name, description, url, auth, token } = form;
    try {
      const res = await fetch(id ? `${base}/${id}` : base, {
        method: id ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json", ...(id ? {} : { "Idempotency-Key": requestKey }) },
        body: JSON.stringify({
          name,
          description,
          ...(id ? {} : { url, auth }),
          ...(auth === "token" && token ? { token } : {}),
        }),
      });
      if (!res.ok) {
        // A refused request frees its key for the corrected one.
        setForm({ ...form, requestKey: crypto.randomUUID() });
        throw new Error(await readApiError(res));
      }
      const saved: Connector = await res.json();
      setForm(null);
      refresh();
      if (id) toast.success("Connector saved.");
      else if (auth === "sign_in") toast.success("Connector added. Sign in to load its tools.");
      else await act(saved.id, "/refresh-tools", { method: "POST" }, "Connector added. Choose the tools the AI may use.");
    } catch (cause) {
      setFormError((cause as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor="connector-company">Company</Label>
          <Select
            items={Object.fromEntries(companies.map((company) => [company.id, company.name]))}
            value={companyId}
            onValueChange={(value) => setCompanyId(value as string)}
          >
            <SelectTrigger id="connector-company" className="w-64">
              <SelectValue placeholder="Select a company" />
            </SelectTrigger>
            <SelectContent>
              {companies.map((company) => (
                <SelectItem key={company.id} value={company.id}>
                  {company.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Button
          size="sm"
          className="gap-1.5"
          disabled={!companyId}
          onClick={() => {
            setFormError(null);
            setForm({ ...EMPTY, id: null, requestKey: crypto.randomUUID() });
          }}
        >
          <PlusIcon className="size-3.5" />
          Add connector
        </Button>
      </div>

      <p className="text-sm text-muted-foreground">
        Connectors let this company&apos;s AI use tools on an outside MCP server. The AI can send that
        server text from the chat, including database values, so only add servers you trust.
      </p>

      {!companyId ? (
        <p className="rounded-lg border border-dashed border-border px-3 py-8 text-center text-sm text-muted-foreground">
          Select a company to see its connectors.
        </p>
      ) : !current ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : current.error ? (
        <div role="alert" className="flex items-center justify-between gap-3 text-sm text-destructive">
          <span>{current.error}</span>
          <Button variant="outline" size="sm" onClick={refresh}>
            Try again
          </Button>
        </div>
      ) : current.connectors.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-3 py-8 text-center text-sm text-muted-foreground">
          No connectors for this company yet.
        </p>
      ) : (
        current.connectors.map((connector) => {
          const busy = busyId === connector.id;
          const mustSignIn = connector.auth === "sign_in" && !connector.signed_in;
          return (
            <section key={connector.id} className="rounded-lg border border-border">
              <div className="flex flex-wrap items-start justify-between gap-3 p-3">
                <div className="min-w-0">
                  <h2 className="font-medium">{connector.name}</h2>
                  <p className="truncate font-mono text-xs text-muted-foreground">{connector.url}</p>
                  <p className="text-xs text-muted-foreground">
                    {AUTH_LABELS[connector.auth]}
                    {connector.token_hint && ` (${connector.token_hint})`}
                  </p>
                </div>
                <div className="flex items-center gap-1">
                  {mustSignIn ? (
                    <Button size="sm" disabled={busy} onClick={() => signIn(connector)}>
                      Sign in to load tools
                    </Button>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      className="gap-1.5"
                      disabled={busy}
                      onClick={() => act(connector.id, "/refresh-tools", { method: "POST" }, "Tools are up to date.")}
                    >
                      <RefreshCwIcon className="size-3.5" />
                      {busy ? "Working…" : "Check tools"}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Edit ${connector.name}`}
                    onClick={() => {
                      setFormError(null);
                      setForm({
                        ...EMPTY,
                        id: connector.id,
                        requestKey: "",
                        name: connector.name,
                        description: connector.description ?? "",
                        url: connector.url,
                        auth: connector.auth,
                      });
                    }}
                  >
                    <PencilIcon className="size-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove ${connector.name}`}
                    onClick={() => setDeleteTarget(connector)}
                  >
                    <Trash2Icon className="size-3.5 text-destructive" />
                  </Button>
                  <Switch
                    className="ml-2"
                    checked={connector.enabled}
                    disabled={busy}
                    aria-label={`Let the AI use ${connector.name}`}
                    onCheckedChange={(enabled) => patch(connector.id, { enabled })}
                  />
                </div>
              </div>

              {connector.tools.length > 0 && (
                <ul className="divide-y divide-border border-t border-border">
                  {connector.tools.map((tool) => (
                    <li key={tool.name} className="flex items-start justify-between gap-3 px-3 py-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-sm">{tool.name}</span>
                          {!tool.read_only && <Badge variant="destructive">May change data</Badge>}
                        </div>
                        <p className="line-clamp-2 text-xs text-muted-foreground">{tool.description}</p>
                      </div>
                      <Switch
                        checked={tool.enabled}
                        disabled={busy}
                        aria-label={`Let the AI use ${tool.name}`}
                        onCheckedChange={(enabled) => setTool(connector, tool, enabled)}
                      />
                    </li>
                  ))}
                </ul>
              )}
              {connector.tools.some((tool) => !tool.read_only) && (
                <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
                  The AI uses a tool without asking first. Leave tools marked &ldquo;May change data&rdquo; off
                  unless you know they only look things up.
                </p>
              )}
            </section>
          );
        })
      )}

      <Dialog open={form !== null} onOpenChange={(open) => !open && setForm(null)}>
        {form && (
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>{form.id ? "Edit connector" : "Add connector"}</DialogTitle>
              <DialogDescription>
                {form.id
                  ? "The address and sign-in type can't be changed. To use another, remove this connector and add a new one."
                  : "Every tool starts switched off. You choose which ones the AI may use."}
              </DialogDescription>
            </DialogHeader>
            <div className="max-h-[60vh] space-y-3 overflow-y-auto pr-1">
              {formError && (
                <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  {formError}
                </p>
              )}
              <div className="grid gap-1.5">
                <Label htmlFor="connector-name">Name</Label>
                <Input
                  id="connector-name"
                  value={form.name}
                  maxLength={60}
                  placeholder="e.g. SysLab"
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="connector-description">What it holds</Label>
                <Textarea
                  id="connector-description"
                  value={form.description}
                  maxLength={300}
                  placeholder="The AI reads this when deciding whether to use it."
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                />
              </div>
              {!form.id && (
                <>
                  <div className="grid gap-1.5">
                    <Label htmlFor="connector-url">Server address</Label>
                    <Input
                      id="connector-url"
                      type="url"
                      value={form.url}
                      maxLength={500}
                      placeholder="https://example.com/mcp"
                      onChange={(e) => setForm({ ...form, url: e.target.value })}
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="connector-auth">Sign-in</Label>
                    <Select
                      items={AUTH_LABELS}
                      value={form.auth}
                      onValueChange={(value) => setForm({ ...form, auth: value as Auth })}
                    >
                      <SelectTrigger id="connector-auth">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {Object.entries(AUTH_LABELS).map(([value, label]) => (
                          <SelectItem key={value} value={value}>
                            {label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </>
              )}
              {form.auth === "token" && (
                <div className="grid gap-1.5">
                  <Label htmlFor="connector-token">{form.id ? "New access token" : "Access token"}</Label>
                  <Input
                    id="connector-token"
                    type="password"
                    autoComplete="off"
                    value={form.token}
                    placeholder={form.id ? "Leave blank to keep the saved one" : ""}
                    onChange={(e) => setForm({ ...form, token: e.target.value })}
                  />
                  <p className="text-xs text-muted-foreground">
                    Everyone at this company uses it, so they all see what it can see.
                  </p>
                </div>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setForm(null)} disabled={saving}>
                Cancel
              </Button>
              <Button onClick={save} disabled={saving || !form.name.trim() || (!form.id && !form.url.trim())}>
                {saving ? "Saving…" : form.id ? "Save changes" : "Add connector"}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>

      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {deleteTarget?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              The AI stops using it, and everyone&apos;s saved sign-in to it is deleted. Past answers stay in
              their chats.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleteTarget) act(deleteTarget.id, "", { method: "DELETE" }, `${deleteTarget.name} removed.`);
                setDeleteTarget(null);
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
