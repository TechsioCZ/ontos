# Runbook: Commerce portal-auth signing-secret rotation

Owner: `app/verticals/commerce-customer-context`. For a deployment that has not opted into the
realm, use the fresh-deploy runbook.

- `COMMERCE_PORTAL_AUTH_SECRET` — required, ≥32 chars. Never blank or change it: it signs cookies
  while `COMMERCE_PORTAL_AUTH_SECRETS` is empty and `BETTER_AUTH_SECRETS` is absent, and it alone
  decrypts MFA secrets and backup codes written before that list was set.
- `BETTER_AUTH_SECRETS` — must be absent from the vertical's environment. While
  `COMMERCE_PORTAL_AUTH_SECRETS` is empty the vertical passes Better Auth no list, so Better Auth reads
  this variable and, if it is set, signs and encrypts with its first entry instead of
  `COMMERCE_PORTAL_AUTH_SECRET`. Nothing in the vertical stops that read.
- `COMMERCE_PORTAL_AUTH_SECRETS` — comma-separated `version:value`, **current key first**
  (e.g. `2:<new>,1:<old>`). Versions unique non-negative integers, values ≥32 chars. The first
  entry signs and checks every session cookie and encrypts new MFA values; each listed version still
  decrypts what was written under it.

## What a key change does

- Cookies: changing the first key invalidates every existing session cookie. Putting a previous
  first key back makes its unexpired cookies valid again, unless their sessions were revoked.
- Session rows: no key change deletes one. Each unexpired row still counts toward the five-session
  cap, so an account that held five live sessions gets `session_limit_reached` on sign-in until its rows
  expire or are revoked. No old cookie can refresh a row, so a row created with the default
  `rememberMe` expires at most 8 hours (`inactivityLifetimeSeconds`) after the restart. A sign-in with
  `rememberMe: false` gets a row that expires 24 hours after it was created (Better Auth's fixed
  value, equal to `absoluteLifetimeSeconds`), and admission does not shorten it, so such a row can
  count toward the cap for nearly 24 hours after the restart. No row outlives 24 hours from its
  creation.
- Revoking: `CommercePortalAuthSessionLifecycle.revokeAll({ providerSubjectId })` ends one account's
  sessions; `revoke` ends one session. Both are in-process calls. **Known limitation:** no route,
  command or bulk revocation (per tenant or all accounts) exists, so an operator cannot clear
  locked-out accounts. They wait for expiry, or the customer completes a password reset, which
  deletes all of that account's sessions.
- A rotation re-encrypts no stored MFA secret or backup code. A value moves to the current key only
  when Better Auth writes it again: enabling MFA, regenerating backup codes, or redeeming a backup
  code, which rewrites the remaining codes. Each stored value stays readable only while the key that
  wrote it is configured.

## Rotate

1. `openssl rand -hex 32`
2. Prepend it with a new, unused version: `1:<v1>` → `2:<v2>,1:<v1>` (first rotation: set `1:<v1>`).
3. Do not blank or change `COMMERCE_PORTAL_AUTH_SECRET`.
4. Redeploy/restart Commerce Customer Context (config is read once at boot). Every customer must
   sign in again; accounts at the session cap cannot until their old sessions expire or are revoked.
5. Verify.
6. Drop an older entry only when nothing is encrypted under its version. Dropping it ends no session.

Reset and verification tokens are DB-backed and unaffected.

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

1. Put the previous signing key first and keep every version used since the cutover, so MFA values
   written after it (enrolled, regenerated or rewritten by a backup-code redemption) still decrypt:
   `2:<v2>,1:<v1>` → `1:<v1>,2:<v2>`. After a first rotation, never unset the list (version-1 values
   would stop decrypting): put the singular secret's value first under an unused version,
   `1:<v1>` → `0:<value of COMMERCE_PORTAL_AUTH_SECRET>,1:<v1>`.
2. Redeploy/restart. Unexpired, unrevoked sessions from before the rotation work again; cookies
   issued after the cutover stop working, and their rows count toward the cap until they expire.
3. Re-run Verify before retrying.

CI proves the cookie and session-row behaviour, the cap refusal until `revokeAll`, both rollback
forms, and that dropping an old version ends no session, in
`app/verticals/commerce-customer-context/tests/integration/portal-auth-session-provider.test.ts`. Not
proven by CI: release by expiry 8 hours (24 for a `rememberMe: false` sign-in) after a rotation,
password reset as the customer's way out, and MFA values decrypting across rotation and rollback.
