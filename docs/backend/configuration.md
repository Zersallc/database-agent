# Backend configuration

The backend targets Google Cloud, but nothing above the provider interface knows
that. Storage, coordination, secrets, and every database connector are selected
from configuration at boot, so a deployment can run entirely on GCP, put a
tenant's attachments on S3, or run on a laptop with none of it.

Defaults are in-memory across the board. That is what lets `npm run dev` work
with no account, no credentials, and no `.env` — and it is a development
affordance, not a deployment story. `GET /v1/health` says so out loud when a
memory driver is active.

## Providers

Four interfaces, in [`lib/providers/types.ts`](../../lib/providers/types.ts).

| Interface | What it holds | Drivers |
|---|---|---|
| `DocumentStore` | Connections, conversations, messages, runs, queries, playbook, users | `memory`, `firestore` |
| `KeyValueStore` | Rate-limit counters, idempotency records, schema cache | `memory`, `firestore` |
| `BlobStore` | Attachments | `memory`, `gcs`, `s3`, `postgres` |
| `SecretStore` | Database credentials | `env`, `gcp-secret-manager` |

Cloud SDKs are **optional dependencies**, loaded at runtime. A GCP deployment
installs the Google packages; an AWS one installs the AWS packages; a laptop
installs neither. Nothing forces every install to carry every cloud's SDK.

```bash
# Google Cloud
npm install @google-cloud/firestore @google-cloud/storage @google-cloud/secret-manager

# AWS object storage
npm install @aws-sdk/client-s3 @aws-sdk/s3-request-presigner

# Database connectors — only the engines you actually attach
npm install pg              # PostgreSQL, Cloud SQL, AlloyDB
npm install mysql2          # MySQL, MariaDB
npm install @google-cloud/bigquery

# The agent
npm install @anthropic-ai/sdk
```

A missing package is not a crash — the endpoint that needed it returns
`503 provider_unavailable` with the exact `npm install` line to run.

## Environment variables

Nothing is required. Everything below changes a default.

### Providers

| Variable | Default | Notes |
|---|---|---|
| `METADATA_DRIVER` | `memory` | `memory` \| `firestore` |
| `KV_DRIVER` | `memory` | `memory` \| `firestore` |
| `BLOB_DRIVER` | `memory` | `memory` \| `gcs` \| `s3` \| `postgres`. `postgres` keeps uploads in the app's own database, for a deployment with no bucket. On `memory`, every uploaded PDF and image is lost on restart |
| `SECRET_DRIVER` | `env` | `env` \| `gcp-secret-manager` |

### Google Cloud

| Variable | Notes |
|---|---|
| `GOOGLE_CLOUD_PROJECT` | Project ID. Required for Secret Manager |
| `FIRESTORE_DATABASE_ID` | Named database. Omit for the project default |
| `FIRESTORE_ROOT_COLLECTION` | Default `tenants`. Lets several environments share a project |
| `KV_COLLECTION` | Default `kv` |
| `GCS_BUCKET`, `GCS_PREFIX` | Bucket for attachments |
| `SECRET_MANAGER_PREFIX` | Prepended to every secret name, e.g. `dbagent-prod` |

Authentication is Application Default Credentials throughout — the service
account attached to the Cloud Run revision in production,
`gcloud auth application-default login` locally. No key files.

### AWS

| Variable | Notes |
|---|---|
| `S3_BUCKET`, `AWS_REGION` | Required for `BLOB_DRIVER=s3` |
| `S3_ENDPOINT` | For S3-compatible stores (MinIO, R2, Ceph) |
| `S3_PREFIX` | Key prefix |

### Model provider

Configure this in the app — **Settings → Model provider** — rather than here.
A provider added there is a tenant resource: the key goes to the secret store,
several can be kept side by side, and switching between them is one click. The
environment variables are the fallback, used only when a workspace has no
provider of its own, and exist for deployments configured entirely through env
(CI, containers).

| Variable | Default | Notes |
|---|---|---|
| `ANTHROPIC_API_KEY` | — | The default provider's key |
| `MODEL_PROVIDER` | `anthropic` | Preset ID — `qwen`, `openai`, `deepseek`, `groq`, `mistral`, `openrouter`, `together`, `ollama`, `custom` |
| `MODEL_API_KEY` | — | Key for a non-Anthropic provider |
| `MODEL_BASE_URL` | preset default | Overrides the endpoint. Required for `custom` |
| `AGENT_MODEL` | preset suggestion | Must support tool calling, or the agent cannot run SQL |
| `AGENT_EFFORT` | `high` | Anthropic only: `low` \| `medium` \| `high` \| `xhigh` \| `max` |
| `AGENT_MAX_TOKENS` | 32000 | |
| `AGENT_MAX_ITERATIONS` | 12 | Model↔tool round trips before the loop gives up |
| `AGENT_RESULT_CHARS` | 12000 | Characters of row data per query sent to the model. Does not affect the table the reader sees |
| `AGENT_DOCUMENT_CHARS` | 48000 | Characters of attached PDF text put in front of the model, across the conversation: about 20 dense pages. A PDF that fits is shown whole; a longer one shows its opening pages, and the model searches and reads the rest with a `read_pdf` tool |
| `AGENT_CELL_CHARS` | 400 | Longest single cell before it is trimmed, with the trim stated in the value |
| `AGENT_TEMPERATURE` | 0.6 thinking / 0.7 not | OpenAI-compatible only. `default` sends no temperature at all |
| `AGENT_TOP_P` | 0.95 thinking / 0.8 not | OpenAI-compatible only. `default` sends no `top_p` at all |
| `MODEL_REQUEST_TIMEOUT_MS` | 300000 | Generous: a slow local model legitimately takes minutes |

Two adapters cover the field. `anthropic` speaks Claude's Messages API through
the official SDK — the only path with adaptive thinking, effort levels, and
server-side refusal fallback. `openai_compatible` speaks Chat Completions over
plain `fetch`, which covers Qwen, OpenAI, DeepSeek, Groq, Mistral, OpenRouter,
Together and Ollama. Adding an unlisted provider that speaks that format needs
no code: pick `custom` and give it a base URL.

Only `@anthropic-ai/sdk` is a package. The OpenAI-compatible path deliberately
has no dependency — the `openai` package would become a hard requirement for
someone who only ever talks to Qwen, over what is at these endpoints a plain
documented HTTP contract.

**Not every model can do this job.** The agent answers by calling a `run_sql`
tool, so a model without tool-calling support will produce prose about SQL it
never ran. That is the first thing to check when a provider "works" but every
answer is vague.

### Other agent settings

| Variable | Default | Notes |
|---|---|---|
| `BIGQUERY_MAX_BYTES_BILLED` | 1 GiB | Per-query ceiling — a runaway query fails cheaply instead of succeeding expensively |
| `MEDIA_CONNECTIONS_ENABLED` | `false` | Whether the agent is offered a workspace's media connections as document libraries. Only `true` or `1` turns it on. It is also the kill switch: off, every library disappears from the agent and the records stay untouched. What keeps database paths away from media records does not depend on it |
| `RETRIEVAL_BASE_URL`, `RETRIEVAL_TOKEN` | unset | The deployment's `default` syslab-server, which media connections name by reference. Never stored on a connection. Without them a library's search reports "not set up" |
| `RETRIEVAL_REQUEST_TIMEOUT_MS` | 15000 | How long one document search may take before it is reported as timed out |

### Attachments in chat

A question can carry PDFs (20 MB, 500 pages read) and images (5 MB). PDF text is
extracted on upload; a PDF with no readable text, such as a scan, is refused in
the chat with the reason. Images go to the model as they are, so the configured
model must accept them.

One image is shown to the model at a time, the newest in the conversation.
`MAX_IMAGES` in [`lib/workspace.ts`](../../lib/workspace.ts) is 1 because the
vLLM server this runs against refuses a prompt with more; raise it together with
that server's `--limit-mm-per-prompt`.

Figures in an answer are checked against the PDF text the model was shown. They
cannot be checked against an image, so while one is in the conversation the
invented-figure check is off.

Deleting a conversation deletes its files, except one another conversation also
uses.

### MCP connectors

A connector lets one company's agent call tools on an outside MCP server. A
Developer adds it under **Database Mapping → Connectors** and ticks the tools;
everything starts off, at most 20 tools are on per company, and a tool whose
definition changes on the server is switched off at the next **Check tools**.
The agent calls a ticked tool without asking first, so leave tools that change
data off.

With **Each person signs in**, people connect their own account under
**Settings → Connectors** and a run uses only the asker's sign-in. A question
asked with an API key cannot use these connectors. The MCP server must accept
`https://<this app>/api/mcp/callback` as a sign-in return address; the host
comes from `AUTH_URL`, or from the request when that is unset. Answers are saved
in chats, which everyone in the company can open.

| Variable | Default | What it does |
|---|---|---|
| `MCP_PRIVATE_HOSTS` | unset | Comma-separated host names on the private network that connectors may reach, over http or https. Every other private address is refused |

Only the Streamable HTTP transport is supported, not the older SSE one or local
programs. [`lib/mcp/fetch.ts`](../../lib/mcp/fetch.ts) has the address rules.

### Limits and behavior

| Variable | Default |
|---|---|
| `RATE_LIMIT_READ` / `_WRITE` / `_QUERY` / `_RUN` | 600 / 120 / 60 / 30 per minute |
| `SCHEMA_CACHE_TTL_SECONDS` | 900 |
| `MAX_UPLOAD_BYTES` | 20 MiB |
| `API_AUTH_MODE` | `open` in development; always `required` in production |
| `WORKSPACE_NAME`, `BOOTSTRAP_USER_NAME`, `BOOTSTRAP_USER_EMAIL` | Seed values for the local workspace |

## Deploying to Google Cloud

A minimal Cloud Run deployment:

```bash
gcloud run deploy database-agent \
  --source . \
  --region us-central1 \
  --service-account database-agent@PROJECT.iam.gserviceaccount.com \
  --set-env-vars METADATA_DRIVER=firestore,KV_DRIVER=firestore,BLOB_DRIVER=gcs,SECRET_DRIVER=gcp-secret-manager,GOOGLE_CLOUD_PROJECT=PROJECT,GCS_BUCKET=BUCKET \
  --set-secrets ANTHROPIC_API_KEY=anthropic-api-key:latest
```

The service account needs `roles/datastore.user`,
`roles/storage.objectAdmin` on the bucket, and
`roles/secretmanager.admin` (it creates secrets on connection create and adds
versions on credential rotation; `secretAccessor` alone is read-only and is not
enough).

**Signed download URLs** additionally need the service account to be able to sign
— either a private key or `roles/iam.serviceAccountTokenCreator` on itself. Without
it, `signedUrl` returns null and attachments stream through the API instead. That
works, but pays egress twice.

### Firestore indexes

Firestore needs a composite index for each `where` + `orderBy` combination. The
queries that need one:

| Collection | Fields |
|---|---|
| `messages` | `conversation_id` ASC, `created_at` ASC, `id` ASC (and the DESC variant) |
| `connections` | `status` ASC, `created_at` DESC, `id` DESC |
| `users` | `email` ASC, `created_at` ASC, `id` ASC |
| `users` | `role` ASC, `created_at` ASC, `id` ASC |

Firestore's error message on a missing index contains a link that creates it.
Deploy them ahead of traffic rather than discovering them in production.

### Rate limits and idempotency at scale

`KV_DRIVER=memory` on a multi-instance deployment is wrong in a way that will not
look wrong: each instance counts separately, so the effective rate limit is the
configured limit times the instance count, and idempotency keys miss whenever a
retry lands on a different instance. Set `KV_DRIVER=firestore`.

Firestore is a workable home for these but not the best one — they are hot,
small, contended writes. When traffic justifies it, implement `KeyValueStore`
against Memorystore or Redis and change one environment variable. Nothing above
the interface changes.

## Multi-cloud and multi-database

This is not a single-customer product, and two things follow.

**Storage varies per deployment.** A customer with a data-residency requirement
or an existing S3 estate gets `BLOB_DRIVER=s3` and nothing else changes. Adding
Azure Blob Storage means implementing `BlobStore` and adding one case to the
registry.

**Databases vary per connection, within one workspace.** A tenant routinely has a
Postgres primary, a BigQuery warehouse, and a MySQL staging box, and the agent
answers across all of them. Each connection carries its own engine and
credentials; the agent, the query endpoint, and the schema endpoint all speak
[`DataSourceConnector`](../../lib/connectors/types.ts) and none of them know
which engine is on the other side.

Adding an engine: implement the interface, register it in
`lib/connectors/index.ts`, and add the value to the `Engine` enum in the spec.
Nothing else changes. Note the asymmetry — adding an engine to that enum is safe,
removing one is a breaking change, so an engine is listed only once its connector
works.

## Security notes

**Credentials never round-trip.** Database credentials and model provider API
keys are both written to the secret store on create and read only at the moment
of use. No endpoint returns them, including the one that accepted them. A model
provider comes back with `key_hint` — the last four characters, masked — which is
enough to tell which key is installed and useless to anyone who intercepts the
response.

This is also why a settings form must send `api_key` only when the user typed a
new one. There is nothing to prefill it with, so a form that round-tripped its
own mask would overwrite the real key with dots.

**Read-only is enforced twice, and only one of them counts.**
[`sql-guard.ts`](../../lib/connectors/sql-guard.ts) rejects anything it cannot
prove is a read, which catches an agent that misread a question and produced a
`DELETE`. It is not a security boundary: the agent writes SQL from user text, so
an adversary is in scope, and a parser-free guard cannot hold against one. **Give
the connection a database role without write privileges.** That is the actual
protection; the guard is defense in depth behind it.

**Tenant isolation is structural.** In Firestore every document lives under
`tenants/{tenant_id}/…`, so a query rooted at the wrong tenant cannot reach
another's data even if application code gets a filter wrong. The tenant always
comes from the credential, never from a request body.

**Attachments download as `attachment`, never `inline`**, with
`X-Content-Type-Options: nosniff` — an uploaded SVG or HTML file rendered inline
would execute in this origin.
