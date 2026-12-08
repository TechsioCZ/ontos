# Own marketing Consent verification, 8 December 2026

Run for lane srest-10 of the REST rework ([ADR-0037](../../../../../docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md))
on branch `srest/10-own-consents`, local and unpushed. Local laptop runs; nothing here is a deployment, and no status of
the [acceptance evidence](../acceptance.md) changes by it: ACT-02 awaits a re-grade.

## Setup

- Private PostgreSQL 18.6 (`localhost:5542`, tmpfs) and SpiceDB v1.57.0 (gRPC 50542, HTTP 8542, memory datastore),
  containers `ontos-srest10-*`, migrated with the tree's own migrations (`pnpm db:migrate`, `pnpm db:verify`) and
  removed afterwards. `ontos_postgres_data` and other sessions' containers were not touched.
- Non-secret CI development values, `APP_ENV_PATH=/dev/null`, `GIT_CONFIG_GLOBAL=/dev/null`,
  `ONTOS_CI_WORKER_SLOT=9`, every run under `caffeinate -i` and `timeout`, one composed file at a time from
  `apps/shell-super-app`, the private SpiceDB restarted before each file.

## (a) Composed suites

Final run on code head `f9cc087a98`, 12:00 to 12:03 CET, each file passing on its first attempt.

| File                         | Result | Passed / failed | Seconds | Covers                                                                                                                                                                                                                             |
| ---------------------------- | ------ | --------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| commerce-storefront-consent  | pass   | 1 / 0           | 71      | list (`NOT_GIVEN`, revision `0`, Notice); give with the shown Notice (one `PROVEN` notice provision); withdraw; `428` without `If-Match`; `412` stale; `403` foreign and unknown profile; no Subject, Party or evidence in answers |
| commerce-storefront-refusals | pass   | 1 / 0           | 101     | every published route, the two Consent routes included, refused for a foreign subject, without `If-Match` and without an idempotency key                                                                                           |

The suite grants the customer the capabilities that Customer Context's binding activation assigns through the Privacy
portal role `privacy.core.consent-subject`; the assignment itself is proven by Customer Context's unit tests. The
marketing Purpose and Notice are created through Privacy's own Actions; the Privacy Subject is inserted directly,
because its Action needs Party Registry, which the composed world does not start.

## (b) Unit, boundary and contract checks

| Command                                                                                                        | Result   | Passed / failed |
| -------------------------------------------------------------------------------------------------------------- | -------- | --------------- |
| `rstest run --project unit` in `verticals/privacy`                                                             | pass     | 620 / 0         |
| `rstest run --project unit` in `verticals/commerce-customer-context`                                           | **FAIL** | 1749 / 11       |
| `rstest run` in `packages/commerce-storefront-api-contracts`                                                   | pass     | 183 / 0         |
| `rstest run --project unit` in `verticals/commerce-storefront-api`                                             | pass     | 346 / 0         |
| `storefront-definition`, `storefront-openapi`, `contract-baseline`, no update flag                             | pass     | 97 / 0          |
| `rstest run --project unit` in `apps/shell-super-app`                                                          | pass     | 1410 / 0        |
| `node scripts/channel-ingress-boundary.mts`                                                                    | pass     |                 |
| `node scripts/check-module-entrypoint-boundaries.mts`                                                          | pass     |                 |
| `node scripts/check-ontos-api-boundaries.mts`                                                                  | pass     |                 |
| `pnpm authorization:inventory:check`                                                                           | pass     |                 |
| `node ./scripts/quality-audit.mts --tool knip`                                                                 | pass     |                 |
| `pnpm lint`                                                                                                    | pass     |                 |
| `pnpm api:check`                                                                                               | pass     |                 |
| `ultramodern typecheck --build` of Privacy, its contracts, Customer Context, the edge, its contracts and Shell | pass     |                 |

## Failures and classification

- **Customer Context unit, 11 failures, environment.** `enrollment-continuation-release-admission` (7),
  `native-crypto-http-composition` (1) and `price-group-temporal-transport` (3) need build output this worktree does not
  have; none touches the binding or the portal role.
- **Shell tests typecheck, environment.** Two `TS7016` errors, both inside `node_modules` (`@modern-js/codesmith`); no
  source file of the tree.
- **Privacy integration, partly not runnable here.** Of the four Consent-related integration files, three tests pass;
  two files stop on the laptop's `pg_dump` 17.11 against the PostgreSQL 18.6 server ("Schema-only dump failed") and on
  composition metadata that needs build output.
- **Defects found and fixed before the final run.** The Privacy Read was refused until the authorization catalog was
  regenerated with `privacy.core.own-consent.read`. Customer Context refused the binding Read relayed by Privacy until
  it admitted that relay (`accessActor`, `rights`). The refusals suite needed a body and `:consentId` for the change
  route and a world with Privacy.

## Review fixes, 8 December 2026 afternoon

Rerun for the review fixes of lane srest-10 on branch `srest/10-fixes` (from `71890bbc65`, local and unpushed), on the
uncommitted fix tree before its commits. Same setup as above on a fresh private PostgreSQL 18.6 (`localhost:5546`) and
SpiceDB v1.57.0 (gRPC 50546, HTTP 8546), containers `ontos-srest10f-*`, migrated (`pnpm db:migrate`, `pnpm db:verify`,
both pass) and removed afterwards; `ontos_postgres_data` and other sessions' containers were not touched.

### What changed

- **If-Match under concurrency.** The own change takes a transaction-scoped advisory lock on its Consent scope and
  reads the scope's revision again before it records anything; a change prepared on an older revision is `412`. A repeat
  of a committed change under its Idempotency-Key is answered from Core's record without running again.
- **Only the own change is authorized.** The deployed Consent Self-Service authority answers only the request the
  Action built from the customer's own change; a stated `CURRENT_PROFILE_BINDING` request keeps the unavailable
  authority.
- **Any own Consent can be withdrawn.** The list also carries every other own Consent that is given or unresolved and
  can be withdrawn, without a channel or Notice; giving stays marketing only and only for a not given offered channel
  (`404` for one already given). An unresolved Consent that cannot be withdrawn (a Subject binding conflict, or an
  ended Purpose Version) is not listed. A refusal is listed as `NOT_GIVEN` without decision id or time.
- **Opaque Consent id.** `consentId` is `consent-` and 40 hexadecimal characters of a domain-separated SHA-256 of
  Tenant, Legal Entity and scope, resolved back inside Privacy.
- **Party lookup.** Privacy reads only the Data Subjects of the binding's Party through the existing
  `privacy_subjects_party_idx`, not the whole Subject table.
- **Rollout of the portal role.** Customer Context's Action `commerce.customer-context.consent-portal-roles.assign`
  assigns `privacy.core.consent-subject` to every Active Retail binding activated before Privacy's release (pages of 1
  to 100 bindings, `afterBindingId` / `nextAfterBindingId`; `CONSENT_ROLE_UNRELEASED` until Privacy's release declares
  the role). Run it once per Tenant and Legal Entity after Privacy's release; see
  [Commerce Storefront API](../../../architecture/COMMERCE_STOREFRONT_API.md#own-marketing-consent). Migration
  `20261208122454_privacy-consent-role-backfill` adds its paged binding listing.

### (a) Composed suites

| File                         | Result | Passed / failed | Seconds | Covers                                                                                                                                                                                                           |
| ---------------------------- | ------ | --------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| commerce-storefront-consent  | pass   | 1 / 0           | 64      | the earlier cases, plus opaque ids, the same give repeated under its key (same answer, no second decision), `404` on giving again, two simultaneous changes on one revision (one `200`, one `412`, one decision) |
| commerce-storefront-refusals | pass   | 1 / 0           | 86      | unchanged                                                                                                                                                                                                        |

Final run on the fix tree as committed, on a freshly created and migrated private stack, each file passing on its first
attempt. An earlier Consent run failed: the change answered `503` because the advisory lock key was joined with NUL
characters, which PostgreSQL text does not accept. The key is now joined with colons.

### (b) Unit, boundary and contract checks

| Command                                                                                                        | Result   | Passed / failed |
| -------------------------------------------------------------------------------------------------------------- | -------- | --------------- |
| `rstest run --project unit` in `verticals/privacy`                                                             | pass     | 625 / 0         |
| `rstest run --project unit` in `verticals/commerce-customer-context`                                           | **FAIL** | 1752 / 11       |
| `rstest run` in `packages/commerce-storefront-api-contracts`                                                   | pass     | 183 / 0         |
| `rstest run --project unit` in `verticals/commerce-storefront-api`                                             | pass     | 347 / 0         |
| `storefront-definition`, `storefront-openapi`, `contract-baseline`, no update flag (in the edge run above)     | pass     |                 |
| `rstest run --project unit` in `apps/shell-super-app`                                                          | pass     | 1410 / 0        |
| `drizzle-kit check` of Customer Context                                                                        | pass     |                 |
| `node scripts/channel-ingress-boundary.mts`                                                                    | pass     |                 |
| `node scripts/check-module-entrypoint-boundaries.mts`                                                          | pass     |                 |
| `node scripts/check-ontos-api-boundaries.mts`                                                                  | pass     |                 |
| `pnpm authorization:inventory:check`                                                                           | pass     |                 |
| `node ./scripts/quality-audit.mts --tool knip`                                                                 | pass     |                 |
| `pnpm lint`                                                                                                    | pass     |                 |
| `pnpm api:check`                                                                                               | pass     |                 |
| `ultramodern typecheck --build` of Privacy, its contracts, Customer Context, the edge, its contracts and Shell | pass     |                 |

### Failures and classification

- **Customer Context unit, 11 failures, environment.** The same three files as above need build output this worktree
  does not have; the backfill's own unit test passes.
- **`pnpm authorization:inventory:check` and `pnpm api:check` failed once, environment.** Each ran during a composed
  run whose temporary `.ontos-contract-*` folder vanished mid-scan; both passed when rerun alone.
- **`pnpm lint` failed once, fixed.** Ordering, an unbranded Consent id Schema, a discarded failure cause, a duplicated
  literal and test typing in the fix tree; the rerun passes with no suppression.

### Not changed, and why

- **The Consent id is an unkeyed hash.** Privacy holds no secret to key it with; a keyed hash needs a new deployment
  secret. The id is domain-separated by Tenant and Legal Entity, and the scope name cannot be read from it, but it
  can be recomputed by someone who knows a scope name.
- **Customer Context's binding Read is not restricted to Privacy's relay.** Core does not tell a Read which module
  relays the call; its description now says it returns the bound customer's own Party to every caller it admits.
- **Customer Context is called inside Privacy's Action transaction.** Core offers no step before the transaction;
  the scope lock is taken only right before the writes, so it is held for the writes alone.
