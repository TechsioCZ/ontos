# Run environment and result of the Buyer holder lane (w63)

`I2` and `I5` were regenerated at `bf47cd50c2` (clean tree; later commits of this lane touch only this folder). `I1`, `I3` and
`I4` are not regenerated here and stay at the commits their files name. Packaged outputs: one `pnpm build` at `1935fad883`;
`assortment` rebuilt at a later clean commit (its production sources are identical to `1935fad883`; this lane changes no
production code).

Throwaway native services (Docker did not answer): PostgreSQL 17.11 (Homebrew), port 5963, database `ontos_ci`, migrated with
`pnpm db:migrate`; SpiceDB v1.57.0 memory datastore, ports 50963/8963, restarted before every harness and journey invocation;
`docker exec ... pg_dump|pg_restore` served by a shim onto that port; `CI=true`, `ONTOS_CI_WORKER_SLOT=13`,
`ONTOS_STOREFRONT_ACCEPTANCE_BUILD=reuse`, `nice -n 10`, one worker, one scenario per invocation.

## What was wrong

The w53 report named Assortment and Customer Context (a Counterparty holder's memberships read never asked). That was not the
cause, and no production code changed. Found by running the journey and recording what Assortment decided inside the owner:

- **First step of the Buyer journey, at `1935fad883`:** both Buyers' empty read answered 403 `PROFILE_ACCESS_DENIED`. A later test
  commit (`e21e468a6a`) had dropped the Counterparty customer role's capabilities from the Buyer world's grants, so the edge's
  `portal-counterparty-subjects` read was refused. Restored (`c141b26c90`, then `bf47cd50c2`: the role is owner-private source that `check:module-contracts` refuses a shared test source to import, so its one needed capability, `portal-counterparty-subjects.read`, is named).
- **Then Assortment answered INDETERMINATE (`MISSING_CONFIGURATION`: no participating Candidate).** The Buyer world bound its
  VISIBILITY and PURCHASE rules through the owner's persistence service with the default Channel `B2C`; the Buyer's candidate is B2B,
  so no rule applied. Bound for `B2B` the same journey runs to the end (`8306c303f6`). A Counterparty subject asks for no
  memberships by design: Assortment's ordinary resolution applies a Customer Group audience to a Retail profile subject only
  (`audienceCanBeApplicable`, `groupMembershipsAreComplete`), so there is nothing for a Counterparty holder to read.

## Buyer journey (`commerce-storefront-cart-buyer-journey.test.ts`, one per run)

Real, run: B2B application, Market, Counterparty with two Buyers (owner `grant_access` grants), TAX buyer VAT declaration through
TAX's own service; both Buyers' empty reads; four admissions 200; Assortment ELIGIBLE; Availability; Price Group resolution;
Pricing PRICED; TAX `displayMode` NET for the declared VAT payer and GROSS for a second Counterparty declared NON_PAYER; the Cart's
verification and its own add (CREATED, revision 1); read back, same-key retry (stored reply), conflict 422, change (revision 2),
remove 204; the second Buyer reads `NO_OPEN_CART` and its PATCH with the first Buyer's line and revision answers 404
`CUSTOMER_DATA_NOT_FOUND` (nothing disclosed, the first Cart unchanged); Checkout entry `ALLOWED`, the Cart owner answers ENTER
and the Cart stays OPEN at the same revision; revoking `counterparty.purchase.prepare` of the second Buyer after the owners'
admission and before the Cart's verification refuses the write 403 `ACTION_PERMISSION_DENIED` and no Cart is written; revoking
`counterparty.cart.read` refuses that Buyer's read 403 and not the other Buyer's.

SUBSTITUTED: the Buyers' portal capabilities (the role's own-Counterparty-list capability and the Cart/admission capabilities are granted through the
test role access; the Action that assigns the role is not run in the world; owner gap #1932, #2113); SQL owner seeds (display price,
stock, Commerce Quantity rule, TAX state); the B2B application and Market rows; the reviewed Buyer group (#1933).

## Not proven

- A right revoked **after** the Cart issued its candidate receipt and before the write (the receipt lives about 30 seconds):
  the write went through when the grant was revoked immediately before `add-cart-item`. Not asserted either way; Cart and
  Customer Context to say whether that window is accepted (#1906).
- A Buyer in a browser (no B2B deployment is hosted), price confirmation after a Pricing change, a Customer Group audience for
  a Counterparty (Assortment's design has none; product decision if wanted).
- The browser journeys were not run in this lane; I2's browser parts stay BLOCKED_UPSTREAM as the plan declares them.
