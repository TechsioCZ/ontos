# Run environment and result of the Guest acceptance lane (w52)

Evidence `I1`–`I5` were regenerated on code commit `97c24c3fd7` (the later type-only commit of `cart-handoff.service.ts` changes no runtime behaviour) (clean tree; the evidence commit that follows touches only this
folder). Packaged output: `pnpm build` at clean HEAD `5928601ef7`, then `commerce-cart` rebuilt at `3f82f8ff07`
(the only production change of this lane: `a54e019444`, `3f82f8ff07`); later commits touch only `apps/shell-super-app/tests/**`.

Throwaway native services (Docker did not answer): PostgreSQL 17.11 (Homebrew), port 5952, database `ontos_ci`, `pnpm db:migrate`;
SpiceDB v1.57.0 memory datastore, ports 50952/8952, restarted before every harness invocation; `docker exec ... pg_dump|pg_restore`
served by a shim; `CI=true`, `ONTOS_STOREFRONT_ACCEPTANCE_BUILD=reuse`, one scenario per invocation
(`cart-acceptance.mts --scenario <KEY>`). I4 was run twice: the first run failed `i4.parallel` with 504 on both overlapping
changes (not reproduced; the repeat passed and is the evidence).

Result: I1 3 BLOCKED_UPSTREAM + 5 SUBSTITUTED; I2 6 BLOCKED_UPSTREAM; I3 5 BLOCKED_UPSTREAM; I4 1 BLOCKED_UPSTREAM + 4 SUBSTITUTED;
I5 1 BLOCKED_UPSTREAM + 1 SUBSTITUTED + 1 PASS. 0 FAIL. No browser step is PASS: every one rests on SQL-written owner seeds and the
plain-http `localhost` origin, so it stays SUBSTITUTED.

## Defects found and fixed

- Production: the Cart's Checkout entry Read read the Cart without the base the edge's receipt judged, so the receipt never opened
  and every entry answered `REFUSED / AUTHORITY_UNAVAILABLE` (D24 503). Test first `dad9202ba0`, fix `a54e019444`/`3f82f8ff07`.
- World seed: the Catalog tax category was `STANDARD`, which is no TAX classification code, so TAX answered `MISSING_FACT TAX_RULE` and
  no Cart could be READY (`2271eb23a4`: the world states `cz-standard-goods`). The browser world also lacked the Cart population authority.

## Gaps (owner, issue)

- Reference Storefront BFF drops `amounts.tax`/`displayMode`: the page cannot show the Tax D24 states (#1975).
- One anti-forgery cookie per backend: an older tab's first change answers 403 `origin not allowed` (storefront-foundation CSRF; #2002).
- Not driven: I3 (price up/down via Pricing, Quantity normalization, Voucher): Pricing's `revise` is a scheduled revision, no owner routine changes the current price at once.
- Retail/Buyer: lane w51 (admit guards) and the missing B2B world.
