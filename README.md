# ProjectMT — Supabase Engineering Showcase

A production service layer for a multi-tenant field-operations SaaS (work orders, projects, scheduling, storage). Built without an Express/Fastify server — Supabase is the backend. All security is enforced at the database layer via RLS policies keyed to the JWT.

---

## What This Demonstrates

### Authentication & Session Management
- Single `onAuthStateChange` subscription covers sign-in, sign-out, and token refresh
- Parallel `Promise.all` load of person + instance + role records on session init, with a 10-second abort timeout to prevent infinite loading states
- JWT claim validation: instance ID returned from DB is cross-checked against the JWT `user_metadata` claim — defends against stale sessions

### Typed Supabase Client
- `createClient<Database>` wired to a TypeScript-generated `Database` type, giving compile-time column and return-type safety on every query
- Named table, storage, and auth accessor objects — refactoring a table name is a one-line change

### RLS-Aware Multi-Tenant Data Access
- Every query scoped by `instance_id` pulled from `useAuth()` at the service layer, never passed in by callers — tenant isolation is enforced structurally, not by convention
- PostgREST embedded relations (`select('*, project_assignments(person_id)')`) to avoid N+1 round-trips

### SECURITY DEFINER Stored Procedures via RPC
- Complex multi-step writes (complete a work order, record photo metadata) routed through PostgreSQL `SECURITY DEFINER` functions over the PostgREST RPC endpoint
- Atomicity, audit logic, and aggregate queries (`get_work_order_counts_by_date_range`, `get_work_orders_by_technician_and_date`) pushed to the DB layer rather than assembled client-side

### Optimistic UI with Snapshot Rollback
- Mutations apply locally before the network call (temp UUID placeholder on create)
- Any failure reverts state to the pre-mutation snapshot — no stale data leaks to the UI

### Partial-Update Safety
- `updateTask` builds the payload conditionally — only explicitly provided fields are sent, preventing `undefined` values from nullifying untouched DB columns

### Tenant-Scoped Storage
- Upload path encodes the tenant boundary: `{instanceId}/{workOrderId}/{timestamp}_{filename}` — mirrors the Storage RLS folder policy
- `createSignedUrl` (1-hour expiry) used instead of public URLs — bucket stays private

### Cache-First Data Loading
- `useInstances` reads the instance record already resolved by `AuthContext` rather than issuing a duplicate DB query; falls back to a live query only during pre-auth onboarding flows

---

## Supabase Feature Coverage

| Feature | Pattern Used |
|---|---|
| Auth (GoTrue) | `onAuthStateChange`, `signInWithPassword`, `getSession`, `resetPasswordForEmail` |
| PostgREST | CRUD, embedded relations, `.rpc()` |
| Row Level Security | All queries tenant-scoped; JWT claim validation in auth context |
| Storage | Private bucket, signed URLs, tenant-scoped paths |
| Typed Client | `createClient<Database>` with generated types |
| SECURITY DEFINER RPCs | Atomic writes, aggregate queries |
| JWT / Metadata | `user_metadata.instance_id`, `user_metadata.person_id` |
| Multi-tenant SaaS | Instance-based data partitioning across all tables |

---

## Stack

TypeScript · React · Supabase (Auth, PostgREST, Storage, RPC) · PostgreSQL
