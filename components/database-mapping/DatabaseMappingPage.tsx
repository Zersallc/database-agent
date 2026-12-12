"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useSession } from "next-auth/react";
import { toast } from "sonner";
import { DatabaseIcon, PencilIcon, PlusIcon, RefreshCwIcon, Trash2Icon, ZapIcon } from "lucide-react";
import { DataAccessDialog } from "@/components/companies/DataAccessDialog";
import type { ExportableColumnDef } from "@/components/shared/DataTable";
import { DataTable } from "@/components/shared/DataTable";
import { FilterBar, useFilteredData, type FilterConfig } from "@/components/shared/FilterBar";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ConnectorsSetupSection } from "./ConnectorsSetupSection";
import { DocumentLibrariesSection } from "./DocumentLibrariesSection";
import { canManageDocumentLibraries } from "./media-connection-form";

type SchemaColumn = {
  name: string;
  data_type: string;
  nullable: boolean;
  primary_key: boolean;
  description: string | null;
};

type MappingConnection = {
  id: string;
  name: string;
  engine: string;
  status: string;
  host: string | null;
  port: number | null;
  database: string | null;
  username: string | null;
  ssl: boolean;
};

type ApiRow = {
  company_id: string;
  company_name: string;
  connection: MappingConnection;
  is_managed: boolean;
  table_name: string;
  columns: SchemaColumn[] | null;
};

type Row = ApiRow & { groupKey: string; groupLabel: string };

type Company = { id: string; name: string };

const ENGINES = [
  { value: "postgres", label: "PostgreSQL" },
  { value: "mysql", label: "MySQL" },
  { value: "bigquery", label: "BigQuery" },
];

const ADD_FORM_EMPTY = {
  companyId: "",
  name: "",
  engine: "postgres",
  host: "",
  port: "",
  database: "",
  username: "",
  password: "",
  ssl: true,
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong.";
}

function groupKeyFor(connection: MappingConnection): string {
  return `${connection.engine}::${connection.host ?? ""}::${connection.database ?? connection.id}`;
}

function buildRows(apiRows: ApiRow[]): Row[] {
  return apiRows
    .map((row) => ({
      ...row,
      groupKey: groupKeyFor(row.connection),
      groupLabel: row.connection.database || row.connection.name,
    }))
    .sort(
      (a, b) =>
        a.groupLabel.localeCompare(b.groupLabel) ||
        a.company_name.localeCompare(b.company_name) ||
        a.table_name.localeCompare(b.table_name)
    );
}

const FILTER_CONFIG: FilterConfig<Row>[] = [
  { column: "database", label: "Database", type: "enum", getValue: (row) => row.groupLabel },
  { column: "engine", label: "Engine", type: "enum", getValue: (row) => row.connection.engine },
  { column: "company", label: "Company", type: "enum", getValue: (row) => row.company_name },
  { column: "status", label: "Status", type: "enum", getValue: (row) => row.connection.status },
];

export function DatabaseMappingPage({
  initialTab,
  initialCompanyId,
  signInResult,
}: {
  initialTab?: string;
  initialCompanyId?: string;
  signInResult?: string;
}) {
  const { data: session } = useSession();
  // Presentation only. Every media route re-checks the role server-side with
  // `requireDeveloperRole`; an Admin who reaches this page (it is admin-gated,
  // not developer-gated) simply is not shown a tab they would be refused.
  const showDocumentLibraries = canManageDocumentLibraries(session?.user?.role);

  const [apiRows, setApiRows] = useState<ApiRow[]>([]);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyConnectionId, setBusyConnectionId] = useState<string | null>(null);

  const [dataAccessTarget, setDataAccessTarget] = useState<{ companyId: string; companyName: string } | null>(
    null
  );

  const [addOpen, setAddOpen] = useState(false);
  const [addForm, setAddForm] = useState(ADD_FORM_EMPTY);
  const [saving, setSaving] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  const [editTarget, setEditTarget] = useState<Row | null>(null);
  const [editForm, setEditForm] = useState(ADD_FORM_EMPTY);
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const [assignTarget, setAssignTarget] = useState<Row | null>(null);
  const [assignCompanyId, setAssignCompanyId] = useState("");
  const [assigning, setAssigning] = useState(false);

  const [columnsTarget, setColumnsTarget] = useState<Row | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<{ companyId: string; connection: MappingConnection } | null>(
    null
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [mappingRes, companiesRes] = await Promise.all([
        fetch("/api/database-mapping"),
        fetch("/api/companies"),
      ]);
      const mappingBody = await mappingRes.json();
      setApiRows(mappingBody.rows ?? []);
      const companiesBody = await companiesRes.json().catch(() => ({}));
      setCompanies(companiesBody.companies ?? []);
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const rows = useMemo(() => buildRows(apiRows), [apiRows]);
  const companyNameById = useMemo(() => new Map(companies.map((c) => [c.id, c.name])), [companies]);

  function openAdd() {
    setAddForm(ADD_FORM_EMPTY);
    setAddError(null);
    setAddOpen(true);
  }

  async function submitAdd() {
    setAddError(null);
    if (!addForm.companyId) return setAddError("Pick a company.");
    if (!addForm.name.trim()) return setAddError("Name is required.");

    setSaving(true);
    try {
      const res = await fetch(`/api/companies/${addForm.companyId}/connections`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: addForm.name.trim(),
          engine: addForm.engine,
          credentials: {
            host: addForm.host || undefined,
            port: addForm.port ? Number(addForm.port) : undefined,
            database: addForm.database || undefined,
            username: addForm.username || undefined,
            password: addForm.password || undefined,
            ssl: addForm.ssl,
          },
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? "Couldn't register this database.");
      }
      toast.success(`Database registered.`);
      setAddOpen(false);
      load();
    } catch (cause) {
      setAddError(describeError(cause));
    } finally {
      setSaving(false);
    }
  }

  function openEdit(row: Row) {
    setEditTarget(row);
    setEditForm({
      companyId: row.company_id,
      name: row.connection.name,
      engine: row.connection.engine,
      host: row.connection.host ?? "",
      port: row.connection.port ? String(row.connection.port) : "",
      database: row.connection.database ?? "",
      username: row.connection.username ?? "",
      password: "",
      ssl: row.connection.ssl,
    });
    setEditError(null);
  }

  async function submitEdit() {
    if (!editTarget) return;
    setEditError(null);
    if (!editForm.name.trim()) return setEditError("Name is required.");

    setEditSaving(true);
    try {
      const res = await fetch(
        `/api/companies/${editTarget.company_id}/connections/${editTarget.connection.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: editForm.name.trim(),
            host: editForm.host || undefined,
            port: editForm.port ? Number(editForm.port) : undefined,
            database: editForm.database || undefined,
            username: editForm.username || undefined,
            password: editForm.password || undefined,
            ssl: editForm.ssl,
          }),
        }
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? "Couldn't save changes.");
      }
      toast.success("Connection updated.");
      setEditTarget(null);
      load();
    } catch (cause) {
      setEditError(describeError(cause));
    } finally {
      setEditSaving(false);
    }
  }

  function openAssign(row: Row) {
    setAssignTarget(row);
    setAssignCompanyId("");
  }

  const assignCandidates = assignTarget
    ? companies.filter(
        (c) => !rows.some((r) => r.groupKey === assignTarget.groupKey && r.company_id === c.id)
      )
    : [];

  async function submitAssign() {
    if (!assignTarget || !assignCompanyId) return;
    setAssigning(true);
    try {
      const res = await fetch(
        `/api/companies/${assignTarget.company_id}/connections/${assignTarget.connection.id}/assign`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ target_company_id: assignCompanyId }),
        }
      );
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? "Couldn't assign this company.");
      }
      toast.success(`${companyNameById.get(assignCompanyId)} assigned.`);
      setAssignTarget(null);
      load();
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setAssigning(false);
    }
  }

  async function testConnection(companyId: string, connectionId: string) {
    setBusyConnectionId(connectionId);
    try {
      const res = await fetch(`/api/companies/${companyId}/connections/${connectionId}/test`, {
        method: "POST",
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "Test failed.");
      if (body.status === "connected") {
        toast.success(`Connected (${body.latency_ms ?? "?"}ms).`);
      } else {
        toast.error(`${body.status}${body.detail ? `: ${body.detail}` : ""}`);
      }
      load();
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setBusyConnectionId(null);
    }
  }

  async function refreshTables(companyId: string, connectionId: string) {
    setBusyConnectionId(connectionId);
    try {
      const res = await fetch(`/api/companies/${companyId}/connections/${connectionId}/register-tables`, {
        method: "POST",
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "Couldn't read this connection's tables.");
      toast.success(`${body.tables?.length ?? 0} table(s) registered.`);
      load();
    } catch (cause) {
      toast.error(describeError(cause));
    } finally {
      setBusyConnectionId(null);
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    const res = await fetch(
      `/api/companies/${deleteTarget.companyId}/connections/${deleteTarget.connection.id}`,
      { method: "DELETE" }
    );
    if (res.ok) {
      toast.success(`${deleteTarget.connection.name} removed.`);
      setDeleteTarget(null);
      load();
    } else {
      const body = await res.json().catch(() => ({}));
      toast.error(body.error ?? "Couldn't remove that database.");
    }
  }

  const columns: ExportableColumnDef<Row>[] = [
    {
      id: "database",
      accessorFn: (row) => row.groupLabel,
      header: "Database",
      meta: { exportHeader: "Database", exportValue: (row) => row.groupLabel },
      cell: ({ row }) => {
        const r = row.original;
        return (
          <div>
            <div className="flex items-center gap-2">
              <DatabaseIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="font-medium">{r.groupLabel}</span>
              <Badge variant="outline">{r.connection.engine}</Badge>
            </div>
            {r.connection.host && (
              <div className="ml-5.5 font-mono text-xs text-muted-foreground">
                {r.connection.host}
                {r.connection.port ? `:${r.connection.port}` : ""}
              </div>
            )}
          </div>
        );
      },
    },
    {
      id: "table",
      accessorFn: (row) => row.table_name,
      header: "Table",
      cell: ({ row }) =>
        row.original.table_name ? (
          <span className="font-mono text-xs">{row.original.table_name}</span>
        ) : (
          <span className="text-xs text-muted-foreground">No tables registered yet</span>
        ),
    },
    {
      accessorKey: "company_name",
      header: "Company",
      meta: { exportHeader: "Company", exportValue: (row) => row.company_name },
      cell: ({ row }) => <span className="font-medium">{row.original.company_name}</span>,
    },
    {
      id: "columns",
      accessorFn: (row) => row.columns?.length ?? 0,
      header: "Columns",
      cell: ({ row }) => {
        const r = row.original;
        if (!r.columns) return <span className="text-xs text-muted-foreground">—</span>;
        return (
          <Button variant="outline" size="sm" onClick={() => setColumnsTarget(r)}>
            {r.columns.length} column{r.columns.length === 1 ? "" : "s"}
          </Button>
        );
      },
    },
    {
      accessorFn: (row) => row.connection.status,
      id: "status",
      header: "Status",
      cell: ({ row }) => (
        <Badge variant={row.original.connection.status === "connected" ? "default" : "outline"}>
          {row.original.connection.status}
        </Badge>
      ),
    },
    {
      id: "actions",
      header: "",
      enableSorting: false,
      cell: ({ row }) => {
        const r = row.original;
        const busy = busyConnectionId === r.connection.id;
        return (
          <div className="flex justify-end gap-1">
            {r.is_managed ? (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Manage tables"
                onClick={() => setDataAccessTarget({ companyId: r.company_id, companyName: r.company_name })}
              >
                <DatabaseIcon className="size-3.5" />
              </Button>
            ) : (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Refresh tables"
                disabled={busy}
                onClick={() => refreshTables(r.company_id, r.connection.id)}
              >
                <RefreshCwIcon className="size-3.5" />
              </Button>
            )}
            <Button variant="ghost" size="icon-sm" aria-label="Edit" onClick={() => openEdit(r)}>
              <PencilIcon className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Assign to another company"
              onClick={() => openAssign(r)}
            >
              <PlusIcon className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Test connection"
              disabled={busy}
              onClick={() => testConnection(r.company_id, r.connection.id)}
            >
              <ZapIcon className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Remove"
              onClick={() => setDeleteTarget({ companyId: r.company_id, connection: r.connection })}
            >
              <Trash2Icon className="size-3.5 text-destructive" />
            </Button>
          </div>
        );
      },
    },
  ];

  const filters = useFilteredData(rows, FILTER_CONFIG);

  return (
    <div className="space-y-4 p-6">
      <div className="flex items-center gap-2">
        <DatabaseIcon className="size-5 text-muted-foreground" />
        <h1 className="text-lg font-semibold">Database Mapping</h1>
      </div>

      <Tabs defaultValue={initialTab === "connectors" ? "connectors" : "databases"}>
        <div className="-mx-1 overflow-x-auto px-1">
          <TabsList>
            <TabsTrigger value="databases">Databases</TabsTrigger>
            {showDocumentLibraries && (
              <TabsTrigger value="document-libraries">Document libraries</TabsTrigger>
            )}
            {showDocumentLibraries && <TabsTrigger value="connectors">Connectors</TabsTrigger>}
          </TabsList>
        </div>

        <TabsContent value="databases" className="mt-4 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <p className="text-sm text-muted-foreground">
              Every table in every registered database, one row each, and which company can see it.
              Access is enforced by a dedicated Postgres role per company, not an app-level filter.
            </p>
            <Button size="sm" className="shrink-0 gap-1.5" onClick={openAdd}>
              <PlusIcon className="size-3.5" />
              Add database
            </Button>
          </div>

          <FilterBar
            data={rows}
            filterConfig={FILTER_CONFIG}
            search={filters.search}
            onSearchChange={filters.setSearch}
            activeFilters={filters.activeFilters}
            onFilterChange={filters.setFilterValues}
            onClearFilter={filters.clearFilter}
            searchPlaceholder="Search tables…"
          />

          <DataTable
            data={filters.filtered}
            columns={columns}
            loading={loading}
            getRowId={(row) => `${row.connection.id}::${row.table_name}`}
            exportFileName="database-mapping"
            emptyMessage="No databases registered yet."
          />
        </TabsContent>

        {/* Document libraries are a different kind of source: no credentials,
            no tables, no SQL test. They share this page because both answer
            "what can this company's agent read", but nothing above is reused
            below — the SQL controls stay database-only on purpose. */}
        {showDocumentLibraries && (
          <TabsContent value="document-libraries" className="mt-4">
            <DocumentLibrariesSection companies={companies} />
          </TabsContent>
        )}
        {showDocumentLibraries && (
          <TabsContent value="connectors" className="mt-4">
            <ConnectorsSetupSection
              companies={companies}
              initialCompanyId={initialCompanyId}
              signInResult={signInResult}
            />
          </TabsContent>
        )}
      </Tabs>

      {dataAccessTarget && (
        <DataAccessDialog
          companyId={dataAccessTarget.companyId}
          companyName={dataAccessTarget.companyName}
          open={dataAccessTarget !== null}
          onOpenChange={(open) => {
            if (!open) {
              setDataAccessTarget(null);
              load();
            }
          }}
        />
      )}

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Add database</DialogTitle>
            <DialogDescription>
              Register a database for a company. Credentials are encrypted at rest and never
              shown again after saving — its tables are registered automatically right after.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            {addError && <p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{addError}</p>}

            <div className="grid gap-1.5">
              <Label htmlFor="db-company">Company</Label>
              <Select
                items={Object.fromEntries(companies.map((c) => [c.id, c.name]))}
                value={addForm.companyId}
                onValueChange={(value) => setAddForm({ ...addForm, companyId: value as string })}
              >
                <SelectTrigger id="db-company">
                  <SelectValue placeholder="Select a company" />
                </SelectTrigger>
                <SelectContent>
                  {companies.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="db-name">Name</Label>
              <Input
                id="db-name"
                value={addForm.name}
                onChange={(e) => setAddForm({ ...addForm, name: e.target.value })}
                placeholder="e.g. Production warehouse"
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="db-engine">Engine</Label>
              <Select
                items={Object.fromEntries(ENGINES.map((e) => [e.value, e.label]))}
                value={addForm.engine}
                onValueChange={(value) => setAddForm({ ...addForm, engine: value as string })}
              >
                <SelectTrigger id="db-engine">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ENGINES.map((e) => (
                    <SelectItem key={e.value} value={e.value}>
                      {e.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="db-host">Host</Label>
                <Input id="db-host" value={addForm.host} onChange={(e) => setAddForm({ ...addForm, host: e.target.value })} />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="db-port">Port</Label>
                <Input id="db-port" value={addForm.port} onChange={(e) => setAddForm({ ...addForm, port: e.target.value })} placeholder="5432" />
              </div>
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="db-database">Database</Label>
              <Input id="db-database" value={addForm.database} onChange={(e) => setAddForm({ ...addForm, database: e.target.value })} />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="db-username">Username</Label>
                <Input id="db-username" value={addForm.username} onChange={(e) => setAddForm({ ...addForm, username: e.target.value })} />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="db-password">Password</Label>
                <Input
                  id="db-password"
                  type="password"
                  value={addForm.password}
                  onChange={(e) => setAddForm({ ...addForm, password: e.target.value })}
                  autoComplete="off"
                />
              </div>
            </div>

            <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2">
              <div>
                <Label htmlFor="db-ssl" className="cursor-pointer">
                  Use SSL
                </Label>
                <p className="text-xs text-muted-foreground">
                  Turn off for a self-hosted database with no TLS configured.
                </p>
              </div>
              <Switch
                id="db-ssl"
                checked={addForm.ssl}
                onCheckedChange={(ssl) => setAddForm({ ...addForm, ssl })}
              />
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setAddOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button onClick={submitAdd} disabled={saving}>
              {saving ? "Saving…" : "Register database"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={editTarget !== null} onOpenChange={(open) => !open && setEditTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Edit — {editTarget?.connection.name}</DialogTitle>
            <DialogDescription>
              The password already saved is never shown again — leave it blank to keep it, or
              enter a new one to rotate it.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            {editError && <p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{editError}</p>}

            <div className="grid gap-1.5">
              <Label htmlFor="edit-name">Name</Label>
              <Input id="edit-name" value={editForm.name} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="edit-host">Host</Label>
                <Input id="edit-host" value={editForm.host} onChange={(e) => setEditForm({ ...editForm, host: e.target.value })} />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="edit-port">Port</Label>
                <Input id="edit-port" value={editForm.port} onChange={(e) => setEditForm({ ...editForm, port: e.target.value })} />
              </div>
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="edit-database">Database</Label>
              <Input id="edit-database" value={editForm.database} onChange={(e) => setEditForm({ ...editForm, database: e.target.value })} />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="edit-username">Username</Label>
                <Input id="edit-username" value={editForm.username} onChange={(e) => setEditForm({ ...editForm, username: e.target.value })} />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="edit-password">New password</Label>
                <Input
                  id="edit-password"
                  type="password"
                  value={editForm.password}
                  onChange={(e) => setEditForm({ ...editForm, password: e.target.value })}
                  placeholder="Leave blank to keep current"
                  autoComplete="off"
                />
              </div>
            </div>

            <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2">
              <div>
                <Label htmlFor="edit-ssl" className="cursor-pointer">
                  Use SSL
                </Label>
                <p className="text-xs text-muted-foreground">
                  Turn off for a self-hosted database with no TLS configured.
                </p>
              </div>
              <Switch
                id="edit-ssl"
                checked={editForm.ssl}
                onCheckedChange={(ssl) => setEditForm({ ...editForm, ssl })}
              />
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setEditTarget(null)} disabled={editSaving}>
              Cancel
            </Button>
            <Button onClick={submitEdit} disabled={editSaving}>
              {editSaving ? "Saving…" : "Save changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={assignTarget !== null} onOpenChange={(open) => !open && setAssignTarget(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Assign company — {assignTarget?.groupLabel}</DialogTitle>
            <DialogDescription>
              Gives another company its own connection to this same database, reusing the
              credentials already on file. You can restrict which tables it sees afterward.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-1.5">
            <Label htmlFor="assign-company">Company</Label>
            {assignCandidates.length === 0 ? (
              <p className="text-sm text-muted-foreground">Every company already has access.</p>
            ) : (
              <Select
                items={Object.fromEntries(assignCandidates.map((c) => [c.id, c.name]))}
                value={assignCompanyId}
                onValueChange={(value) => setAssignCompanyId(value as string)}
              >
                <SelectTrigger id="assign-company">
                  <SelectValue placeholder="Select a company" />
                </SelectTrigger>
                <SelectContent>
                  {assignCandidates.map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setAssignTarget(null)} disabled={assigning}>
              Cancel
            </Button>
            <Button onClick={submitAssign} disabled={assigning || !assignCompanyId}>
              {assigning ? "Assigning…" : "Assign"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={columnsTarget !== null} onOpenChange={(open) => !open && setColumnsTarget(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              Columns — {columnsTarget?.table_name}
            </DialogTitle>
            <DialogDescription>{columnsTarget?.groupLabel}</DialogDescription>
          </DialogHeader>
          <div className="max-h-96 overflow-y-auto rounded-lg border border-border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Column</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Nullable</TableHead>
                  <TableHead>Key</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(columnsTarget?.columns ?? []).map((col) => (
                  <TableRow key={col.name}>
                    <TableCell className="font-mono text-xs">{col.name}</TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">{col.data_type}</TableCell>
                    <TableCell className="text-xs">{col.nullable ? "Yes" : "No"}</TableCell>
                    <TableCell className="text-xs">{col.primary_key ? "PK" : ""}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setColumnsTarget(null)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {deleteTarget?.connection.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              The chat agent for this company loses access to it immediately. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete}>Remove</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
