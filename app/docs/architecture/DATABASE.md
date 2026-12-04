# Database Architecture

Operation scope, scoped owner services and RLS follow [Governed Data Access and Operation Scope](./DATA_ACCESS.md); database identities, grant manifests and the trusted tenant context follow [Database Trust Boundaries](./DATABASE_TRUST_BOUNDARIES.md). MicroVertical boundaries follow [MicroVertical Architecture](./MICROVERTICALS.md), and state changes follow [Action Execution](./ACTIONS.md).

## Ownership and migrations

- Core, Auth and every MicroVertical own separate PostgreSQL schemas and migration histories. PostgreSQL schema `public` owns no OntOS application tables.
- Never hand-edit a committed `migration.sql` or rename a migration folder; the bookkeeping table matches rows by folder name and content hash.
- After adding a migration or rebasing a branch that adds one, run `pnpm db:check`; it validates each owner's snapshot chain and reports non-commutative migrations across branches.
- Generated migration SQL is an output of the typed schema. Handwritten migration SQL must not replace an expressible typed Drizzle schema definition.

## Drizzle cohort

OntOS deliberately tracks the Drizzle v1 release-candidate channel, pinned to an exact build, instead of waiting for `1.0.0` stable. `drizzle-orm`, `drizzle-kit` and the Better Auth line move as one cohort.

- Declare relations with `defineRelations`. Better Auth runs through `@app/better-auth-effect-drizzle` on the owner's native executor, so it opens no connection of its own and a Better Auth transaction runs inside the executor's transaction.
- Declare governed tables with `<schema>.table.withRLS(...)` and the `@app/core-runtime` policy helper matching the reading identity's scope authority: `tenantRlsPolicies` / `tenantLegalEntityRlsPolicies`, `gatewayScoped*` for `gateway_grant` identities, `sessionScoped*Read*` for dedicated `session_setting` worker reads.

### Bumping the cohort

1. Bump `drizzle-orm` and `drizzle-kit` together in every owner manifest, plus the Better Auth cohort when its Drizzle peer range moves; run `mise exec -- pnpm install --no-frozen-lockfile`.
2. Run `pnpm db:generate` and `pnpm db:check`; both must report no changes for unchanged schemas. A generated folder for an unchanged owner is a converter or reader regression, not a schema change, and must not be applied or committed. When Kit emits false check-constraint or index rebuilds, normalize the latest snapshots by stripping only each entity's own `"<schema>"."<table>".` qualifier from index `where` predicates, check `value` expressions and expression index columns. Leave RLS policy predicates qualified; stripping them reintroduces a false `ALTER POLICY` migration.
3. On an isolated disposable PostgreSQL cluster (login and password changes are cluster-wide), create a copy of a migrated database (`create database <name> template ontos`). Point `DATABASE_ADMIN_URL` and every runtime identity URL at it (configuration rejects a runtime URL that targets another database); point the optional `COMMERCE_PORTAL_AUTH_DATABASE_*` pair at a disposable realm or leave it unset, because its runner migrates whatever that pair targets. Verify the effective targets, then run `pnpm db:migrate` twice followed by `pnpm db:verify`. Row counts per owner must not change and the second run must be a no-op.
4. Run `pnpm db:migrate` and `pnpm db:verify` against an empty database.
5. Run `pnpm db:test` and the full gate.

## Typed Drizzle and Effect

Every application query and mutation runs inside an Effect service, uses the owning package's typed Drizzle tables and query builders, and preserves expected failures in a declared Effect error channel. Application code must not use interpolated or string-concatenated SQL, untyped result objects, or exported promise-only database APIs when Drizzle and Effect can represent the behavior.

Queries are native Effects: yield them directly and map their typed error at the owning repository or service. Transaction callbacks return an Effect; the native SQL client owns connection acquisition, commit, rollback, savepoints and interruption. Do not wrap native queries in `Effect.tryPromise`, or start another runtime inside a transaction callback.

Owners assign domain meaning only to their exact PostgreSQL code/constraint pairs. Native SQL settlement failures use the defect channel; transaction owners narrow only `SqlError` to their declared failure and preserve all other defects. The Action runtime distinguishes an uncertain commit acknowledgement from a failed body, retains the failed body for rollback diagnostics, and resolves uncertainty from the durable invocation marker instead of rerunning the Action.

## Narrow SQL exceptions

Drizzle's parameterized `sql` tagged template is allowed only for:

- typed schema checks, index predicates, and defaults;
- migration or bootstrap work; or
- a documented operation that cannot be represented by a Drizzle query builder.

Every application-level exception needs a nearby explanation and a focused test. Parameters must remain values in the tagged template; never construct SQL by joining or interpolating strings. Raw native Drizzle reads explicitly pass `'objects'` as the second argument to `execute<Row>`: the default raw mode exposes the underlying driver result instead of the object-row array.

## Configuration and lifecycle

Missing or malformed configuration is an expected typed Effect error. There is no silent localhost fallback. Pool acquisition and server-side statement deadlines remain configured on the pool; a local timeout does not prove that PostgreSQL stopped executing a statement.

## Canonical, Projected, and Artifact Data

PostgreSQL is canonical for operational state. Neo4j, search documents, reporting aggregates, and other read models are projections: they may lag, must be rebuildable, and must not become the only source for business writes, audit, billing, or authorization. SpiceDB remains the separate authorization store and must not be used as the business relationship graph.

Binary content belongs in object storage. PostgreSQL owns its metadata, lifecycle, links, evidence references, and authorization context. Storage keys are collision-resistant technical identifiers, not user filenames or business hierarchy. Preserve an optional original filename as provenance and a sanitized display filename for presentation; neither establishes ownership or uniqueness.

After ingest completes, record exact byte size and a SHA-256 hash of the stored bytes. Treat the storage key, provider object-version reference, size, and content hash as immutable content identity. Presentation metadata and processing state may change independently.

Legal or compliance immutability requires provider-enforced WORM/Object Lock. Record the requested and verified provider state in the evidence reference. Database constraints and application permissions alone provide application-level protection and must not be described as storage-level WORM.
