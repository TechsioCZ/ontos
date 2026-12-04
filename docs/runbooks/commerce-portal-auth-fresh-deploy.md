# Runbook: Commerce portal-auth fresh deployment

Owner: `app/verticals/commerce-customer-context`. Scope: opting a deployment into the
`commerce_auth` realm for the first time. Product decision: **no backfill** — this covers a clean
opt-in, not migrating an existing deployment's users into the realm.

## Environment

Runtime: set all of these, or none (none is the supported opt-out):

- `COMMERCE_PORTAL_AUTH_URL`, `COMMERCE_PORTAL_AUTH_DATABASE_URL`, `COMMERCE_PORTAL_AUTH_SECRET` —
  the admission keys. Naming some but not all is a misconfiguration and fails the whole vertical at
  boot, not a graceful `503`.
- `RESEND_API_KEY`, `RESEND_FROM_EMAIL` — the configured realm installs Resend email delivery, so
  missing either fails boot (`RESEND_API_URL` defaults).

Migration only: `COMMERCE_PORTAL_AUTH_DATABASE_ADMIN_URL` — a distinct user on the same database as
the runtime URL. The runtime role is created and granted by the migration; nothing else has to be
pre-created.

Optional: `COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS`, `COMMERCE_PORTAL_AUTH_TRUSTED_PROXIES`,
`COMMERCE_PORTAL_AUTH_NODE_ENV`. Leave `COMMERCE_PORTAL_AUTH_SECRETS` unset on a fresh deploy; see the
key-rotation runbook once live.

`COMMERCE_CORE_IDENTITY_BASE_URL` and `COMMERCE_CORE_IDENTITY_API_KEY` are both-or-neither and are
not admission keys. Without both, enrollment start still serves but Attempts do not advance past
it; naming only one is logged and treated as neither.

## Migrate

The deployment migrator (`app/scripts/run-zerops-migrator.mjs`) runs the portal-auth migration,
runtime-role grant and verification whenever both portal-auth database URLs are set. Locally, from
`app/` on a fresh database:

```sh
pnpm db:bootstrap-spicedb
pnpm db:migrate
```

## Verify

```sh
curl -sf https://<deployment-host>/commerce-customer-context-api/commerce-customer-context/readiness
```

Expect `"status":"ready"`. Readiness does not depend on the realm, so then send the portal-auth
sign-in route deliberately wrong credentials with an `Origin` of `COMMERCE_PORTAL_AUTH_URL` or a
listed trusted origin. `401` means the realm is live; `403` `origin_not_trusted` means the probe's
`Origin` is wrong. CI proves this `401` against the migrated realm in
`app/verticals/commerce-customer-context/tests/integration/portal-auth-configured-composition.test.ts`.
Every `503` answers the same `authentication_unavailable`, and sign-in spends its
rate-limit budget before it reaches the realm, so no response or log line names a missing realm:
confirm the admission keys are present in the deployed configuration, then read the rate-limit and
audit errors in the Commerce Customer Context log for a dependency outage.

From `app/verticals/commerce-customer-context`:

```sh
pnpm db:portal-auth:check
pnpm db:portal-auth:verify
```

and from `app/`: `pnpm db:verify`.

## Operating

- An enrollment Attempt that never reaches `COMPLETE` is a normal, resumable state. The continuation
  sweeper re-advances it after a restart and re-runs are safe. Halts are logged at `info` and
  failures at `warn`, both with the Attempt id. Attempts in `RECONCILIATION_REQUIRED` need a human
  decision: an ambiguous Party candidate, or a Retail Portal binding committed without its complete
  reviewed Permission baseline.
- Sign-in, password reset and email verification write an audit intent row before calling the
  provider, so an unreachable `commerce_auth.portal_auth_audit_event` table makes them answer `503`.
  Treat an audit store outage as an authentication outage, not a degraded mode.
