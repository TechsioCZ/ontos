# Runbook: Commerce portal-auth signing-secret rotation

Owner: `app/verticals/commerce-customer-context`. For a deployment that has not opted into the
realm, use the fresh-deploy runbook.

- `COMMERCE_PORTAL_AUTH_SECRET` — required, ≥32 chars, must stay valid even while
  `COMMERCE_PORTAL_AUTH_SECRETS` drives rotation.
- `COMMERCE_PORTAL_AUTH_SECRETS` — comma-separated `version:value`, **current key first**
  (e.g. `2:<new>,1:<old>`). Versions unique non-negative integers, values ≥32 chars.

## Rotate

1. `openssl rand -hex 32`
2. Prepend it with a new, unused version: `1:<v1>` → `2:<v2>,1:<v1>`.
3. Do not blank `COMMERCE_PORTAL_AUTH_SECRET`.
4. Redeploy/restart Commerce Customer Context (config is read once at boot).
5. Verify.
6. Once no live session needs the old key (sessions signed under it have expired), or forced re-auth
   is an intentional operator decision, drop its entry in a separate, later deploy — never in the
   same step as adding the new one.

Dropping an old version forces re-auth for every session signed under it; reset and verification
tokens are DB-backed and unaffected. To revoke sessions outright, use
`CommercePortalAuthSessionLifecycle.revoke` / `revokeAll`.

## Verify

From `app/verticals/commerce-customer-context`:

```sh
pnpm db:portal-auth:check
pnpm db:portal-auth:verify
pnpm test:unit -- tests/unit/portal-auth-provider.test.ts
```

Then send the portal-auth sign-in route deliberately wrong credentials with an `Origin` of
`COMMERCE_PORTAL_AUTH_URL` or a listed trusted origin: `401` is expected, and `403`
`origin_not_trusted` means the probe's `Origin` is wrong. Only the `401` proves the realm. A `503`
body is generic, and sign-in spends its rate-limit budget before it reaches the realm, so no response
or log line names a missing realm: confirm the admission keys are present in the deployed
configuration and read the rate-limit and audit errors in the log. Roll back if the vertical failed
to boot or the keys were not read; anything else is a dependency outage, not a rotation fault.

## Rollback

A malformed rotation does not degrade to the `503` path; it fails the boot of the whole vertical.

1. Restore the previous known-good `COMMERCE_PORTAL_AUTH_SECRETS` (and `_SECRET` if touched).
2. Redeploy/restart.
3. Re-run Verify before retrying.
