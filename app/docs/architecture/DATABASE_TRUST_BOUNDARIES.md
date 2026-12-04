# Database Trust Boundaries

Design record for [TechsioCZ/ontos#174](https://github.com/TechsioCZ/ontos/issues/174): narrow PostgreSQL identities and a trusted tenant context, piloted on Party Registry. Checked-in role definitions do not prove how secrets are distributed in production.

## Decisions

| #   | Decision               | Choice                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Trust root (Petr)      | A hardened entry point in PostgreSQL, in schema `trust`, owned by the migration admin. There is no broker or pooler hop.                                                                                                                                                                                                                                                                            |
| D2  | Core access (Petr)     | Each process gets an explicit, checked-in grant manifest. The bootstrap, the owner verifiers, the audit and the tests all read it.                                                                                                                                                                                                                                                                  |
| D3  | Rollback (Petr)        | In place: changes are applied to the same database, forward only. There is no dual path, shim, wrapper or compatibility layer. Re-running the previous bootstrap restores grants only. Policies, Core RLS and the `trust` schema need the rollback release described in [Rollback](#rollback).                                                                                                      |
| D4  | Pilot scope            | Party Registry, which owns schemas `party` and `contacts`. Shell and the other verticals stay on `ontos_runtime`.                                                                                                                                                                                                                                                                                   |
| D5  | Identity split         | The issuer is split out because registration is the trust root: if every `ontos_runtime` process could register, any vertical could mint Party scope. The worker is split out because otherwise `ontos_runtime` would have to keep reading Party tables for the Party worker entry. The worker also has no issuer artifact and uses different Core tables.                                          |
| D6  | Trusted RLS path       | For `party_registry_runtime`, every forced-RLS table in `party` and `contacts`, Party rows in `core.search_index_entries`, inserts of Party-produced `core.domain_events` and `core.outbox_messages` rows, and Party row locks on `core.tenants` take tenant and legal entity only from the `trust.current_*` accessors.                                                                            |
| D7  | Issuer-backed artifact | The issuer-registered gateway scope grant. Shell, connected as `shell_gateway_issuer`, registers the SHA-256 digest of every Ed25519 assertion it issues for an enrolled audience. The JWT contract does not change, and no extension is needed.                                                                                                                                                    |
| D8  | Trusted state          | A sealed, transaction-local setting, `ontos_trust.scope`. Its HMAC-SHA-256 key never leaves the database. The seal is bound to the top-level transaction ID (`xid8`), to `session_user`, and to a deadline sealed inside it (stored grant expiry + 30 s; the stored expiry is capped at 300 s after registration). The deadline is checked against `clock_timestamp()` every time the seal is read. |
| D9  | Core evidence          | Party request evidence (`core.action_invocations`, `core.audit_events`, `core.data_access_events`) is constrained to its module and trusted tenant, including the applicable legal-entity boundary. That isolates evidence; it does not prove that the claimed business event occurred.                                                                                                             |
| D10 | Worker                 | The worker is excluded from the trusted path. Its Core write privileges are reduced to lock-only wherever Core takes a row lock.                                                                                                                                                                                                                                                                    |
| D11 | Credentials            | Passwords for the dedicated logins are Zerops service secrets on `migrator`, and each service that needs one references it explicitly. They are never Zerops project variables, because every service inherits those.                                                                                                                                                                               |

## Grant manifest

Identities, role names, URL keys, Cloudflare bindings, scope authority, audiences and `TRUST_ROUTINES` live in `packages/core-runtime/src/db/database-identity-manifest.ts`. Party's own grants live in `verticals/party-registry/src/db/database-grants.ts`: the process owner declares the Core subset it uses, every entry names the statement that needs it, and Core owners review it. `scripts/postgres/database-role-manifest.mts` composes them into `DATABASE_ROLE_GRANT_MANIFEST`, which the bootstrap applies and the verifiers and the audit compare with the catalog. Which service holds which credential is in `zerops.yaml`, enforced by `scripts/tests/zerops-deployment-contract.test.mts`.

Why lock-only privileges exist: PostgreSQL requires UPDATE privilege on every table that `SELECT ... FOR UPDATE` locks. A row passes `FOR UPDATE` when it satisfies the UPDATE policy's `USING`, and `WITH CHECK (false)` makes every real `UPDATE` fail with 42501.

`ontos_runtime` keeps the legacy blanket bootstrap outside `party` and `contacts`. The new Core RLS gives it one `FOR ALL ... USING (true) WITH CHECK (true)` policy per table, so its behaviour does not change.

`auth.gateway_assertion_redemptions` (migration `20261120130017`, approved during the D20 implementation, see [Core Media, Recorded decisions](CORE_MEDIA.md#recorded-decisions)) is the Shell's own sibling of the per-vertical `gateway_assertion_redemptions` tables: one row per redeemed gateway assertion `(issuer, audience, jti)`, kept until it expires. It holds no tenant data and no secret, has no RLS, and is covered by the existing `auth` blanket bootstrap of `ontos_runtime`; no grant, role or manifest entry was added for it.

## Trusted tenant context

### Lifecycle

```text
Browser / API-key caller
  -> Shell gateway-context issuance
       GatewayIssuer.issue: sign the Ed25519 JWT (claims unchanged, TTL 300 s)
       GatewayScopeGrantRegistrar.register  (no-op unless the audience maps to a gateway_grant role)
         -> shell_gateway_issuer, autocommit: trust.register_gateway_scope_grant(token, aud, jti, principal, tenant, legalEntity, exp)
  -> Party Registry BFF (party_registry_runtime)
       verifyAndRedeem: EdDSA + claims + composition binding + jti redemption
       installOperationalScope(tx, scope)      [Action main tx | Read nested savepoint | Core Search query tx]
         trust.establish_gateway_scope($assertion)
             definer: digest lookup; audience -> SESSION_USER; clock_timestamp() < stored expiry + 30 s
             set_config('ontos_trust.scope', '<xid8>|<deadline>|<session_user>|<tenant>|<legal entity>' || hmac, true)
         trust.current_tenant_id(), trust.current_legal_entity_id()   -- must equal the scope
       owner services -> party / contacts / Core tables, RLS reads only trust.current_*
  -> COMMIT / ROLLBACK: the setting disappears. A copied seal fails the xid8 binding;
     a seal past its deadline fails the clock check.
```

The objects come from the Core migration `packages/core-runtime/drizzle/20261020062648_trusted-gateway-scope/migration.sql` and its successors. Every `trust` routine is owned by the migration admin and has EXECUTE revoked from PUBLIC; the bootstrap grants it only to the roles `TRUST_ROUTINES` names.

### Legal-entity semantics

A grant sealed to L1 may access L1 and tenant-global (NULL legal entity) rows, never L2.
A grant sealed without a legal entity is tenant-wide and may access all entities of that tenant.
No grant still means no tenant and no visible rows. These rules govern both `USING` and
`WITH CHECK`, so updates cannot move a visible row outside the seal.

**Admin-projection decision.** The counterparty admin projections were intentionally tenant-only
before the pilot and support tenant-wide administration.
That is not authority for a request sealed to one legal entity: a copied counterparty or role history
must not bypass its source row's boundary. Both projections now enforce the seal; an explicitly
tenant-wide grant retains the administrative behavior. The role projection uses its constrained,
RLS-protected parent rather than a duplicated, independently writable legal-entity column.

Search uses the same authority rule before installing the original scope: tenant IDs must match;
when both the query and the seal select a legal entity, those IDs must match. A tenant-wide seal may
select any entity, and a query without a selected entity remains valid under an L1 seal. That last
query still selects only `legal_entity_id IS NULL` documents; it does not widen to L1/L2 documents.

A Party scope without an assertion writes only legacy `ontos.*` settings, and Party policies ignore those, so it fails closed.

### Properties

| Required property                                            | How it holds                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Not derivable from settings or from state the role can write | Policies for the role read only `trust.current_*`. These accept only a seal whose HMAC verifies under a key that no runtime role can read. `ontos.*` is ignored. The role has no DML on `trust.*`.                                                               |
| Requires an issuer-backed artifact the role cannot mint      | `establish` needs the preimage of a digest registered through `register_gateway_scope_grant`. Only `shell_gateway_issuer` can execute that routine, and only Shell holds that login. No definer routine accepts tenant or legal-entity IDs chosen by the caller. |
| Transaction-scoped; nothing retained on pooled connections   | `set_config(..., true)`, bound to the top-level `xid8`. A seal copied into a later transaction, including one sent in the same simple-query message, into another backend or into a session-level `SET` has a different or unassigned xid, so it is rejected.    |
| Time-bounded                                                 | The deadline is inside the HMAC and is compared with `clock_timestamp()` on every accessor call. Long transactions and stale `statement_timestamp()` values cannot extend scope.                                                                                 |
| Audience-bound to the calling role                           | `establish` joins `trust.gateway_audience_roles` on `role_name = SESSION_USER`. The role has no memberships, and `SET ROLE` and `SET SESSION AUTHORIZATION` are refused.                                                                                         |
| Built-in features only                                       | `sha256`, `gen_random_uuid`, `pg_current_xact_id`, `clock_timestamp`, `set_config`, `regexp_match`, plpgsql. No Ed25519 extension is needed.                                                                                                                     |

## Non-request paths

- **Party Outbox worker.** Excluded from the trusted path. It holds no issuer artifact, because scope comes from the claimed `core.outbox_messages` row, and it handles every tenant by design. Scope from claim rows in the database would only be sound once no runtime role can write `core.outbox_*` or `core.domain_events` directly; that is a follow-up. The split still removes from the worker all Contacts access, all Party writes, `trust`, `auth` and every other vertical schema.
- **System principals.** A system or support-recovery context has no assertion, so on Party tables it fails closed.
- **Callers from other verticals.** They reach Party through `GatewayIssuer.issue` (Shell API-key issuance or the browser operation gateway), so a grant is registered for each.
- **Admin, seed, verify and audit scripts.** They connect as the migration admin, which owns the tables and is exempt from non-forced RLS.

## Threat model

| Threat (compromised process)                                                                         | After the pilot                                                                                      |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Party BFF forges `ontos.*` to reach another tenant's Party/Contacts rows                             | Blocked on every Party/Contacts table and on Party Search rows                                       |
| Party BFF forges, copies or replays a seal                                                           | Blocked: the key is unreadable; the seal is bound to the xid, the role and the sealed deadline       |
| Party BFF or a non-Party vertical mints a grant                                                      | Blocked: no EXECUTE on the register routine, no DML on `trust`, no Party password                    |
| Party BFF writes events for another tenant or producer, which other verticals then consume           | Blocked: event and outbox inserts are bound to the trusted tenant and `party.registry`               |
| Party BFF reads or changes another vertical's or tenant's invocation, audit or data-access evidence  | Blocked: module-bound and trusted-tenant RLS (fabrication within its own authority remains, limit 3) |
| Party BFF runs DDL, uses another schema, or mutates a sequence or role                               | Denied with 42501                                                                                    |
| Shell or another vertical reads Party data                                                           | Denied (privileges, default privileges and Search rows removed)                                      |
| Worker reads Party data across tenants                                                               | Still possible: read-only on its Party tables and Party Search rows (limit 5)                        |
| `ontos_runtime` forges identity-store rows and obtains genuine Party assertions from Shell over HTTP | Still possible (limit 2)                                                                             |

The negative cases run against real PostgreSQL in `verticals/party-registry/tests/integration/database-role-boundary.test.ts`, `scripts/integration/trusted-gateway-scope.test.mts`, `verticals/party-registry/tests/integration/party-identity-runtime.test.ts` and `packages/core-runtime/tests/integration/gateway-scope-installation.test.ts`. `pnpm database-trust:audit` checks every identity against the manifest; it does not analyze reachability in general, so triggers, rules and cascades each need their own contract and test.

## Operations

Provisioning and credential rotation of the dedicated logins: [Deployment, Database identities](./DEPLOYMENT.md#database-identities).

- **Sealing key rotation.** The admin replaces the pads in `trust.scope_sealing_keys` using the migration's generation block. Seals in in-flight transactions stop verifying; those requests fail and are retried.
- **Gateway Ed25519 key rotation** needs nothing here: grants are keyed by token digest.
- **Errors.** SQLSTATE 42501 with `gateway scope grant is not usable` or `trusted scope seal rejected` marks a forgery, an expiry or a misconfiguration. 22023 marks an invalid registration. The application maps these to `OperationContextUnavailable` or Shell stage `scope_grant` (503), with the cause redacted.
- **Grant volume:** `select audience, registered_by, count(*) from trust.gateway_scope_grants group by 1, 2`. `pg_stat_activity.usename` separates connections per identity.
- **Cost.** Each Party-audience assertion costs one issuer insert plus a bounded prune; each Party scoped transaction costs one `establish` and one xid assignment, including read-only transactions; each statement on a Party RLS table pays an accessor initplan (a regexp, two SHA-256 calls and a key-row read).

### Rollback

Rollback is in place and forward-only. It is one rollback release applied to the same database; redeploying the previous release on its own does **not** work. The previous verifiers reject the `trust` schema and the widened composition policy, and the previous bootstrap does not retarget policies. The rollback release:

1. Reverts the pilot's source changes but **keeps** every applied pilot migration folder, journal and snapshot.
2. Runs `db:generate` for `@app/core-runtime` and `@app/party-registry`, so Drizzle emits `ALTER POLICY ... TO "ontos_runtime"` with the `ontos.*` predicates for the Party policies, `DROP POLICY` for the worker and identity policies, `DISABLE ROW LEVEL SECURITY` on the pilot's Core tables, and `ALTER POLICY` for the composition and Search policies.
3. Ships the reverted bootstrap, which grants `party` and `contacts` back to `ontos_runtime`, and the reverted wiring, which points Party back to `DATABASE_URL` and `HYPERDRIVE` and drops the Shell issuer binding.
4. Adds an explicit **post-owner-migrations retirement step**, not a Core migration. The migrator runs
   Core before Contacts and Party, so it must first finish the Core inverse migrations, then Contacts,
   then Party, and verify that no surviving policy references a pilot-specific `trust` object. Only
   then may this step retire pilot-specific objects and grants and run
   `GRANT TEMPORARY ON DATABASE <db> TO PUBLIC;`. Preserve schema `trust` and everything another
   owner still uses. Do not work from a list: before retiring any `trust` object, search every
   owner's migrations (function and trigger bodies included), every application caller under
   `apps/`, `packages/` and `verticals/` (the Shell calls `trust` routines in direct SQL), and the
   role bootstrap's `EXECUTE` and schema `USAGE` grants for it, and keep whatever a retained
   routine itself reads. Neither a policy count nor `pg_depend`
   detects these. Today that is at least mandate execution (`trust.lock_access_scope_fence`),
   registered-workload authorization, the source-execution fence, gate and source-effect routines
   that Core, Assortment and Symmy Integration call, and `trust.scope_mac` with the
   `trust.scope_sealing_keys` row it reads, which Commerce Customer Context calls.
   After removing remaining dependencies, retire the pilot roles
   idempotently as admin. Run the rollback release's verifiers and grant audit only after retirement;
   they must expect the retained `trust` schema and its non-Party routines and assert only that the
   retired objects are absent, because the pre-pilot verifiers reject that schema. Never
   retire `trust` objects before owner `ALTER POLICY` migrations: cascading would delete those
   policies and the later alters would fail with SQLSTATE 42704.

Rehearse the complete Core → Contacts → Party → retirement → verification sequence on an isolated disposable PostgreSQL cluster, including policy counts before and after retirement, then rehearse a mandate, a registered-workload call, a source-gated Symmy write and a Commerce membership decision. Login roles are cluster-global, so a disposable database on a cluster shared with other lane tests is not enough. Party recovers when the migrator finishes.

## Explicit limits

1. Only Party Registry's request path is trusted. `ontos_runtime` can still forge `ontos.*` for every non-pilot table. It keeps cross-schema DML and `TEMPORARY`, and can execute many definer routines. These are accepted baseline findings, not regressions.
2. **Identity stores.** `ontos_runtime` can still write `auth.*`, `core.principals` and `core.principal_auth_bindings`. A compromised shared-runtime process could create an API key or binding and obtain genuine Party assertions from Shell over HTTP (inferred). The database trust root does not protect against identity forgery that happens before the issuer.
3. **Evidence integrity within authority.** Request-role invocation, audit, data-access and domain-event policies enforce the trusted tenant, module, and sealed entity-or-global rule. A compromised Party process can still fabricate evidence within that authority, including tenant-global rows; these policies are isolation controls, not proof that the business event happened.
4. **Metadata.** Tenant IDs/status and module states remain cross-tenant metadata. Legal-entity, principal and binding metadata require the trusted tenant, but legal-entity IDs/status within that tenant are not restricted to the selected entity. Column grants exclude names and secret payloads.
5. **Worker.** The worker reads its Party tables and Party Search rows under forgeable `ontos.*`. It holds the global Outbox matching and claim authority that `ontos_runtime` has, so it could suppress or delay deliveries for other verticals by setting `matched_at`. Its locks on `tenants`, `domain_events` and `tenant_module_states` cannot write.
6. **Bearer reuse.** A compromised Party BFF can establish scope for any tenant whose live assertion it received, until its stored expiry + 30 s.
7. The `trust` routines are owned by the migration admin, which is a superuser on Zerops (inferred). A bug in a definer routine therefore has superuser reach. Static SQL, a pinned `search_path` (`scripts/tests/trust-routine-static-sql.test.mts`) and the catalog checks reduce the risk; a NOLOGIN owner is a follow-up.
8. A role can `ALTER ROLE` itself for user-settable parameters and change its own password; the bootstrap resets them and the audit flags role settings. Bearer assertions are bind parameters of `register` and `establish`. On PostgreSQL 18, `log_parameter_max_length_on_error` is USERSET: a compromised issuer or request session can raise it and cause bearer assertions to enter error logs. The zero bootstrap default mitigates accidental logging but does not prevent malicious session overrides; restrict log access and retention.
9. Advisory locks share one global keyspace. A compromised Party BFF can hold the composition-authority key and block every vertical (denial of service).
10. Effective grants on stage and production are unknown until the audit runs there.
11. Local development keeps every credential in one `.env`, so locally the split is not a boundary.
12. The sealing key is in database backups. Anyone with a backup and database access can forge seals, but that already amounts to admin access.
13. The worker split is a database boundary only inside the dedicated service. Inside `outbox-worker-host`, the same process also holds `DATABASE_URL`.
