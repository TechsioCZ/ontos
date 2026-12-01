# D24 acceptance evidence — #1427

**Verdict: D24 is not accepted and nothing here is production ready.** Of the 30 rows of the #1427
matrix, 14 pass (ID-01 to ID-05, ID-07, ID-08, RD-06, ACT-01 to ACT-04, ACT-07, SEC-04), 12 are
partial, 4 are blocked (ID-06, RD-04, RD-07, ACT-06) and none fails. This is delivery evidence for the
stated revisions, not current guidance. It changes no GitHub state. Related:
[roll-ups and per-issue verdicts](rollups.md), [downstream handoff](handoff.md).

## Pinned revision and limits of this evidence

- Branch `feat/d24-commerce-storefront-api`, rebased onto `origin/main` at `c1d2d0440c` on
  29 November 2026; the latest rows cite their own commits. No upstream, pull request, CI run or
  deployment. There is **no deployment snapshot**.
- Rows ID-09, RD-01 to RD-10, ACT-02, ACT-03 and SEC-01 to SEC-04 were reviewed again in the afternoon
  of 1 December ([row runs](#row-runs-1-december-2026-afternoon)). The earlier sections below keep what
  was true when they were written, the payment term preference routes included.
- Rows ID-08, RD-02, RD-06, RD-08 to RD-10, ACT-01 to ACT-05, SEC-01 and SEC-02 were rewritten on
  1 December 2026 from
  [composed changes, diagnostics and bounds](#composed-changes-diagnostics-and-bounds-1-december-2026).
  RD-08, SEC-01 and SEC-02 were updated again from
  [edge defects](#edge-defects-1-december-2026) and from
  [codes, owner records and redaction](#codes-owner-records-and-redaction-1-december-2026).
- The matrix rows were written over several revisions. "Final tree runs" states what was repeated on
  `cf99765a64`, [the latency section](#anonymous-product-list-latency-30-november-2026) on
  `541cbf6211`, [set-based assessment](#set-based-catalog-assessment-30-november-2026) on
  `0a74896646` and
  [staff visibility administration](#staff-visibility-administration-30-november-2026) on
  `4597eebacb`; rows resting on other tests keep their earlier run. IDENT and PERMCTX are described
  under [identity, permission and context proofs](#identity-permission-and-context-proofs-30-november-2026).
- Integration results are local developer runs whose logs are not committed. They were read, not
  repeated, while writing this document.
- The composed test is not a deployed environment. Shell runs in-process with a staff-authentication
  test double; edge and owners are built processes on loopback with a fixture Composition and local
  route limits. Storefront, Market, portal account and profile are seeded by SQL or owner routines;
  registry, credential, module and Permission changes are made the same way, not by published Actions.

Statuses: `PASS` — a test on this branch asserts the row on the composed HTTP path. `PARTIAL` — some
of it is asserted; the gap is named. `FAIL` — behaviour that contradicts the row was observed and is
named. `NOT RUN` — no composed test; unit or stub tests do not count. `BLOCKED` — a required owner
capability, decision or route is missing.

## Tests relied on

| Key     | Test                                                                                                                                 | Last recorded local run (CET)      |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- |
| E2E     | [composed edge](../../../apps/shell-super-app/tests/integration/commerce-storefront-api-context.test.ts)                             | pass, 28 Nov 06:01; changed since² |
| STAFF   | [composed staff](../../../apps/shell-super-app/tests/integration/commerce-storefront-staff-visibility.test.ts)                       | pass, 30 Nov²                      |
| TOKEN   | [token endpoint](../../../apps/shell-super-app/tests/integration/storefront-client-token.test.ts)                                    | pass, 28 Nov 04:51                 |
| EXT     | [external identity](../../../apps/shell-super-app/tests/integration/external-identity-http.test.ts)                                  | pass, 28 Nov 04:51; changed since¹ |
| SESSION | [portal verification](../../../verticals/commerce-customer-context/tests/integration/portal-auth-verification-http.test.ts)          | pass, 28 Nov 06:03                 |
| GRANT   | [Retail grants](../../../verticals/commerce-customer-context/tests/integration/retail-portal-permission-grant-postgres.test.ts)      | pass, 28 Nov 06:03                 |
| BACKF   | [grant backfill](../../../verticals/commerce-customer-context/tests/integration/retail-portal-permission-backfill-migration.test.ts) | pass, 27 Nov 23:54                 |
| RECON   | [reconciliation](../../../verticals/commerce-customer-context/tests/integration/profile-reconciliation-postgres.test.ts)             | pass, 28 Nov 02:07                 |
| CAT     | [Catalog customer reads](../../../verticals/catalog/tests/integration/customer-product-reads-postgres.test.ts)                       | pass, 27 Nov 23:03                 |
| IDENT   | [composed identity](../../../apps/shell-super-app/tests/integration/commerce-storefront-identity.test.ts)                            | pass, 30 Nov                       |
| PERMCTX | [composed permissions](../../../apps/shell-super-app/tests/integration/commerce-storefront-permission-context.test.ts)               | pass, 30 Nov                       |
| ACTIONS | [composed changes](../../../apps/shell-super-app/tests/integration/commerce-storefront-actions.test.ts)                              | pass, 1 Dec³                       |
| DIAG    | [composed diagnostics](../../../apps/shell-super-app/tests/integration/commerce-storefront-diagnostics.test.ts)                      | pass, 1 Dec³                       |
| B2B     | [composed Counterparties](../../../apps/shell-super-app/tests/integration/commerce-storefront-counterparty.test.ts)                  | pass, 1 Dec³                       |
| TERMS   | [composed payment terms](../../../apps/shell-super-app/tests/integration/commerce-storefront-payment-terms.test.ts)                  | pass, 1 Dec³                       |

¹ Repeated on the final tree, see below.

³ Also E2E, STAFF, IDENT and PERMCTX passed on 1 December, see
[composed changes, diagnostics and bounds](#composed-changes-diagnostics-and-bounds-1-december-2026).

² Repeated on `4597eebacb`, see
[staff visibility administration](#staff-visibility-administration-30-november-2026).

## Later runs

On the final tree these passed: composed edge 1/1, token endpoint 1/1, external identity 13/13 and
Catalog customer reads 1/1; typecheck, lint, format, contract, boundary, authorization, database and
generation checks. **The unit and script suites are not green**: 11 Customer Context and 1 Tax unit
tests read absent build outputs, and one script test runs this machine's global git hook inside its
temporary repository. The 11 Customer Context failures also occur on unmodified `main` at
`666edb33f7`; the other two were not compared with `main`.

### Current-user route, 29 November 2026

Code commit `ea068d169e`, local developer runs against a throwaway PostgreSQL and SpiceDB; logs are not
committed. It adds `GET /storefront/v1/me` and one Customer Context Read with its owner routine.

- Passed: composed edge 1/1, token endpoint 1/1 and external identity 13/13; Customer Context Retail
  grants, reconciliation, purchasing subject, database security catalog and portal verification
  integration tests; edge (82), edge contracts and Customer Context contracts unit tests; typecheck,
  lint, format, contract, module contract, API, boundary, authorization catalog, quality and database
  checks.
- Not green: the 11 Customer Context unit tests above and the one script test running a global git
  hook. The Retail grant backfill integration test (BACKF) fails in an earlier membership migration,
  identically with the new migration removed.
- Not run: the full `pnpm check` and `test:integration`, any deployment, and role Adoption in a Tenant
  that already holds the Retail portal role.

### Anonymous Product routes, 29 November 2026

Code commit `9a3c59dea0`, local developer runs against a throwaway PostgreSQL and SpiceDB; logs are
not committed. It adds `GET /storefront/v1/products` and `/products/{productId}`.

The composed test now also runs the real Catalog and Assortment processes. Products are made by
Catalog's own producer and rules by Assortment's own persistence with the administrative login,
because the runtime role cannot write them (see below); retired and draft states are set by SQL.

- Passed: composed edge 1/1; Assortment storefront visibility, candidate read and guest context
  integration 7/7; Customer Context Retail grants integration 1/1; edge (92), edge contracts (18) and
  Assortment (215) unit tests; generator, local environment and Zerops script tests; the full
  `pnpm check` and the database checks.
- Gap at that revision: staff could not create Assortment rules through Actions. Closed for the
  whole shop by [staff visibility administration](#staff-visibility-administration-30-november-2026).
- Not run: the full `test:unit`, `test:scripts` and `test:integration`, any deployment.

### Anonymous Product hardening, 30 November 2026

Code commits `8a798a71f2`, `dce7d68a81` and `a2f779e275`, local developer runs against a throwaway
PostgreSQL and SpiceDB; logs are not committed.

- Decision Evidence is one record per distinct decision facts, not per request; anonymous reads no
  longer lock the Assortment or Catalog fences; the rule set is proved once per request; rule and
  Binding writes require canonical reference identities
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#anonymous-assortment-visibility)).
- Passed: composed edge 1/1; Assortment unit and integration, including the database verifier;
  Catalog classification batch integration; Catalog and Symmy unit tests.
- Not run: any deployment or load measurement.

### Anonymous Product page filling, 30 November 2026

Code commit `222c1febfd`, local developer runs against a throwaway PostgreSQL and SpiceDB; logs are
not committed.

- A list page now depends on visible Products, within a bounded candidate scan
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#anonymous-product-list-and-detail)). The
  page filling is the implementer's design, not confirmed by the product owner.
- Composed: with four hidden active candidates before, between and after two visible Products, `limit=1`
  answers one Product per page, no empty page and no cursor after the last; first pages and their
  continuations at three limits are byte-equal, cursor values aside, to those of a Catalog without
  the hidden ones. With 210 active, not Catalog-ready candidates on each side, the pages are: empty
  with a cursor, the first Product, the second with a cursor, empty without one. Detail answers
  unchanged with a technical session cookie. A UUID-shaped non-UUID selector is 400.
- That budget case runs with a 60 s list deadline, so only the page budget ends a scan. The time bound,
  a page Catalog ends early and a Market change within a traversal are proven by unit tests only.
- Passed: composed edge 1/1; the full `pnpm check`; unit tests of the edge (99), Assortment (217),
  Catalog (1833) and the three changed contract packages; Assortment storefront visibility, candidate
  read and guest context integration 9/9; Catalog customer reads integration 1/1; local environment
  and channel generator script tests.
- Composed setup on a loaded machine took most of the test's 600 s limit, and one such run exceeded
  it. On the same machine, quieter, the run took about 90 s.
- Latency was measured once with a temporary, uncommitted probe (figures in the design). It is not
  load evidence.
- Not run: the full `test:unit`, `test:scripts` and `test:integration`, any deployment.

### Policy administration routines deferred, 30 November 2026

Code commits `d897f7274f` and `8e0079b885`, local developer runs against a recreated throwaway
PostgreSQL and a throwaway SpiceDB; logs are not committed.

- Owner routines that gave the policy Actions a database write path under the runtime role
  (`8c1c6992bc`) were removed again before publication. They are deferred and kept on the unpublished
  branch `d24/assortment-policy-routines`. Earlier runs on a tree that contained them do not describe
  the delivered code where they concern policy administration.
- Gap at that revision: staff could not create, replace, end or retire Assortment visibility policy.
  Closed for the whole shop by
  [staff visibility administration](#staff-visibility-administration-30-november-2026); the routines
  were restored there.
- The Binding configuration read answers the Market and Storefront identities that writes require,
  except for a historical fixture. Proven by unit and persistence tests with the administrative
  login; the runtime role cannot execute that read.
- Passed: `pnpm check`; `db:check`; Assortment database verifier; database trust audit (0 unaccepted);
  Assortment unit 217/217 and integration 18/18; composed edge 1/1.
- Not run: the full `test:unit`, `test:scripts` and `test:integration`, any deployment.

### Final tree runs, 30 November 2026

Code commit `cf99765a64`, local developer runs against a throwaway PostgreSQL and SpiceDB; logs are
not committed.

- Passed: `pnpm check`, `db:check`, 236 generator tests, component and type tests, composed edge,
  token endpoint and external identity integration tests.
- Unit tests: 14239 pass, 13 fail. 11 Customer Context and 1 Tax test read absent build outputs;
  1 Core S3 adapter test timed out under load and passes alone.
- Script tests: 3351 pass, 2 fail. One runs this machine's global git hook inside its temporary
  repository; one module entrypoint test failed under load and passes alone.
- Not run: the full `test:integration`, `pnpm build`, CI, any deployment or load test.

### Anonymous Product list latency, 30 November 2026

Code commits `378f9f10f8` and `541cbf6211`, local developer runs; logs are not committed.

- The list now has Catalog assess only the Products Assortment names, as far as the page needs them
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#anonymous-product-list-and-detail)), and
  Assortment repeats its three owner reads at the same time. No permission, visibility decision,
  revalidation, Decision Evidence or cache rule changed. Core records a data access event per admitted
  read as before, so a list request records more of them, and the one of the candidate read counts
  Product ids that were not yet assessed. Catalog's list read changed its request and answer; the
  public routes did not.
- Machine: one developer machine, 10 processors, PostgreSQL 18 and an in-memory SpiceDB in Docker,
  Node 26. The composed test processes (Shell in the test process, edge and owners as built
  processes) with a temporary, uncommitted probe. 60 active Catalog-ready Products with one Variant
  each, one ALLOW rule, one Product DENY and one Category DENY, both within the first 25 Products.
  Other work ran on the machine throughout.
- Comparison with other containers idle and load average between 5 and 12. Milliseconds, median with
  the range in brackets. "Before" is `c94dab3eb7` with a 60 s list deadline, so no scan was cut short;
  "after" is `541cbf6211` with the 10 s local deadline.

  | Request                | Before (6 repeats) | After (10 repeats) |
  | ---------------------- | ------------------ | ------------------ |
  | Default page (24)      | 6529 (6453–6793)   | 1304 (1270–1818)   |
  | `limit=20`             | 3361 (3274–3483)   | 1438 (1325–1577)   |
  | `limit=50`             | 8789 (7666–9588)   | 3195 (3058–3902)   |
  | Detail                 | 870 (828–930)      | 635 (589–878)      |
  | First request, default | 9083               | 2250               |
  | Second, `limit=50`     | 10205              | 3647               |

  "First request" is the first one to freshly started edge and owner processes, once. Three further
  after runs under load averages of 7 to 25 had default page medians of 1368 to 1599 ms.

- One default request runs 6361 SQL statements across all processes instead of 12047, and Catalog
  assesses 25 Products instead of 50.
- Where a warm default page spends its 1.3 s: the edge's storefront check 65 ms, Catalog candidate
  ids 55 ms, the Assortment listing 370 ms (six delegated owner reads, three of them together), and
  five concurrent Catalog summary calls 740 ms. Each owner call costs about 20 ms for its Shell
  delegation. Catalog needs about 200 SQL statements, one after another, to assess one Product: the
  Current basis is read and read again, and its parts re-read themselves, by design.
- Concurrent default requests, all answered 200 with a 60 s deadline: 4 at once finished in 3.7 s
  (before 10.4 to 13.1 s), 8 at once in 7.1 to 7.8 s (before 13.9 to 14.0 s). One list request now
  holds up to five Catalog connections of that process's pool of ten; further reads wait for one.
- **The deadline is still reachable under load.** With a load average above 40 from other work, the
  default page took 2.6 to 9.6 s and 8 of 10 `limit=50` requests were 504. Before the change, at a
  load average near 20 and the 10 s deadline, 5 of 8 default requests were 504.
- Production mode without instrumentation in the owner processes was not faster. The
  Shell ran inside the test process, and PostgreSQL behind Docker's port forwarding (about 0.4 ms a
  round trip); a deployment has its own values for both.
- Passed: composed edge 1/1; edge (103), Assortment (217), Catalog (1833) and Catalog customer
  contract (5) unit tests; Assortment integration 19/19; Catalog customer reads integration 1/1; local
  environment script tests; the full `pnpm check`.
- Not run: the full `test:unit`, `test:scripts` and `test:integration`, database checks (no database
  change), `pnpm build`, CI, any deployment or load test.
- A local `.env` that states `products.list` `maxOwnerAttempts` below 49 now answers every route 503.
- [Set-based Catalog assessment](#set-based-catalog-assessment-30-november-2026) replaces the
  statement counts, call shape and timings of this section.

### Set-based Catalog assessment, 30 November 2026

Code commits `e77f551b16` to `0a74896646`, local developer runs; logs are not committed.

- Catalog's selection rules are unchanged; they are answered from rows loaded in sets for all asked
  Products, the customer reads read candidates and localized facts in sets, and the edge asks about up
  to 25 Products in one summary call
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#anonymous-product-list-and-detail)). No
  permission, visibility decision, revalidation, response, route limit or cache rule changed. Each
  admitted read still records its data access event, so a list request, which makes fewer summary
  reads, records fewer. The edge asks about the same Products as before; Catalog now assesses each
  one's first Variant, and later ones five at a time, before it walks them, so it can assess some that
  one at a time would have left out.
- Equivalence: [a PostgreSQL suite](../../../verticals/catalog/tests/integration/catalog-selection-readiness-equivalence-postgres.test.ts)
  holds the assessments, customer readiness, detail and summary pages of 36 stored situations and
  their variations. Its expected answers were recorded, and passed, on the code before the change. It
  also compares the loaded assessment with the same rules reading one row at a time, the rows each
  leaves locked for nine situations and two purposes, and the number of queries as Products are added.
  Not covered: Core Media (no input of the assessment), a selected Configuration or Set (still read row
  by row; their own suites ran), and a controlled vocabulary value that is allowed.
- Same machine and fixture as the latency section above, other sessions' work running throughout. A
  default request runs 961 SQL statements across all processes instead of 6361, of them 103 on Catalog
  tables instead of 3502. The assessment of one Product runs about 50 statements instead of about 200,
  of 25 Products about 100.
- Milliseconds, median with the range in brackets, 10 sequential warm repeats. "Before" is the source
  of `6ddfcb2139` for Catalog and the edge. The two sides were run alternately, twice each; load
  averages are those of a ten-processor machine, and no round was quiet.

  | Request                  | Before, load 6–18 | After, load 6–12 | Before, load 15–22 | After, load 15–22 |
  | ------------------------ | ----------------- | ---------------- | ------------------ | ----------------- |
  | Default page (24)        | 3218 (2049–6268)¹ | 857 (805–1063)   | 2208 (1973–3748)   | 1630 (848–2954)   |
  | `limit=20`               | 3575 (1963–6244)  | 895 (821–1025)   | 2466 (1987–6053)   | 1239 (929–2079)   |
  | `limit=50`               | 4855 (3860–8045)  | 1525 (1457–1666) | 4417 (3621–6412)   | 2103 (1848–4597)  |
  | Detail                   | 836 (767–1298)    | 643 (603–748)    | 661 (638–812)      | 772 (689–1014)    |
  | 4 default pages at once² | 5792              | 1791             | 4476               | 2316              |
  | 8 default pages at once² | 7272              | 2913             | 8082               | 5341              |
  | First request, default   | 3279              | 1722             | 3151               | 1998              |
  | Second, `limit=50`       | 6851              | 1744             | 4575               | 2071              |
  | First detail             | 2335              | 647              | 965                | 840               |

  ¹ One further request of that round was 504. ² Time until all answered, mean of two rounds.

- An earlier "before" run at load 6–12 had default 1812, `limit=50` 3616, detail 707, 4 at once 3459
  and 8 at once 7023. **The default page is under 1 s only while the machine is not heavily loaded.**
- Of a warm default page of about 0.86 s: the Assortment listing about 0.46 s (six delegated owner
  reads), Catalog's candidate and summary reads about 0.27 s, the edge's storefront check and the
  Shell delegations the rest. A detail is mostly the Assortment decision.
- Passed: Catalog (1836), storefront edge (104) and local environment value (14) unit tests; all
  Catalog integration suites but one, 32 passed and 6 skipped; composed edge and composed staff; the
  full `pnpm check`.
- Five Catalog receiver suites (10 tests) cannot start without built Module Federation manifests, here
  and on the unchanged code. They passed with a temporary, uncommitted change of the composition
  fixture that states the shared singletons. `catalog-media-ordering-postgres` needs a build and was
  not run.
- Not run: the full `test:unit`, `test:scripts` and `test:integration`, database checks (no database
  change), `pnpm build`, CI, any deployment or load test.

### Staff visibility administration, 30 November 2026

Code commits `04222cec10` to `4597eebacb`, local developer runs against a throwaway PostgreSQL and
SpiceDB; logs are not committed.

- Passed: `pnpm check` (with ignored build output moved aside), `db:check`, `db:verify` also after the
  integration runs; Assortment unit 236/236 and integration 27/27; Catalog Assortment and customer
  product read integration 5/5; composed edge and composed staff; access administration real gate and
  HTTP, external identity and Storefront token integration. The throwaway SpiceDB ran out of memory
  once; the two suites it failed passed after it was restarted.
- Not run: the full `test:unit`, `test:scripts` and `test:integration`, `pnpm build`, CI, any
  deployment or load test.

- Staff publish and revoke shop-wide `ALL`, Product and Category visibility over HTTP: owner
  routines, a local Current check, Catalog existence proofs for Product and Category selectors,
  readable basis fingerprints, no scheduled instants, and an HTTP transport that accepts real
  requests ([design](../../architecture/COMMERCE_STOREFRONT_API.md#staff-administration-of-visibility-rules)).
  Before that last repair every staff Action endpoint answered 400 to any ordinary request, also on
  `main`; the earlier Action tests called the runtime directly.
- Composed, through the real access gate, with one staff person holding only the policy roles and
  their own API key; no other writer touched the policy tables. The anonymous list was: 503 before
  any rule; all three Products after "show all"; without the hidden Product; without the hidden
  Category's Product; unchanged by two refused scheduled commands; restored by each End; unchanged by
  a new Revision, changed by Replace; unchanged by Retire; 503 again after the last `ALLOW` ended.
  Refused without publishing: no role (403), no Catalog permission (403), unknown Product or Category
  (403), another company (403), a retired Rule's Revision (409).
- Staff sign-in is not part of that proof: the staff person's API key is seeded as the other
  credentials are. Key self-issue, role assignment through Access administration and Adoption were
  not run.

#### Anonymous list with many hide rules

One developer machine (10 processors), the composed test processes, a temporary uncommitted probe,
one seller, three listed Products and one `ALLOW` `ALL` rule plus the stated number of Product `DENY`
Bindings, published through the staff commands. Milliseconds, median of 9 warm requests, range in
brackets. "Not candidates": the hidden Products are drafts, so only the policy grows. "200
candidates walked": the same 200 Products are active, not Catalog-ready candidates in every variant,
hidden by a rule or not, and the page ends on its scan budget with a cursor. Load average about 6
falling to 4.

| `DENY` rules | List, not candidates | Detail        | List, 200 candidates walked |
| ------------ | -------------------- | ------------- | --------------------------- |
| 0            | 895 (853–991)        | 628 (605–797) | 3288 (3236–3347)            |
| 200          | 940 (866–1025)       | 681 (671–693) | 3403 (3380–3437)            |

- 200 hide rules added about 50 ms to a short list page and to a detail, and about 115 ms to a page
  that walks 200 candidates.
- An earlier, busier run (load average about 5, 18 over 15 minutes) also measured 50 rules: list 991,
  918 and 1044 ms and detail 721, 716 and 758 ms at 0, 50 and 200 rules; one list sample at 200 rules
  with candidates walked took 18.7 s and is not explained. A run under load averages of 23 to 52 was
  up to 60 % slower throughout.
- Not load evidence: sequential requests, one seller, nothing above 200 rules.
- Publishing is one `create-rule` and one Binding per Product, one after another: 200 Products took
  66 s in the quiet run.

### Identity, permission and context proofs, 30 November 2026

Test commit `463855ed95`, local developer runs against a throwaway PostgreSQL and SpiceDB; logs are
not committed. It adds two composed suites and test fixtures; no product code changed.

- Passed on `134bfcae24`: composed identity (IDENT), composed permissions and context (PERMCTX),
  composed edge and composed staff, all on the changed shared test world. In the batch of four the
  identity suite did not start, another process holding a loopback port; it passed run alone.
- Fixtures: the further applications, their Markets and the Market conflict (which the owner routine
  refuses to create) are written by SQL; so are application, Channel, key, session expiry, session
  removal and binding changes. Reconciliation cases are opened by the owner routine. The Permission
  revocation is the published Action, asked with a seeded staff API key and an assigned role.
- A Shell outage is the fixture Shell answering 503 to all or some paths, then closing its listener.
- Both new suites state a 60 s deadline for every route. With the 10 s local deadline a context
  request answered 504 on a machine with a load average near 100.
- Two applications of one company serve the same customer: customer records belong to the selling
  company, not to the application.
- Not run: the full `pnpm check`, `test:unit`, `test:scripts` and `test:integration`, `pnpm build`,
  CI, any deployment or load test.

### Composed changes, diagnostics and bounds, 1 December 2026

Test commit `5794f6ff9b`, local developer runs against the branch's throwaway PostgreSQL and
SpiceDB; logs are not committed. It adds two composed suites and extends the Counterparty suite. No
product code changed.

- Passed one after another on `1bec52c420` with another session's uncommitted Consent routes in the
  tree: ACTIONS, DIAG, E2E, IDENT, PERMCTX and STAFF. On `79fbccddd9`: TERMS and B2B, the latter again
  with the added repeat assertions while another session's uncommitted test support was in the tree.
- Not every run was green. The machine ran other sessions' suites (load average 8 to 50). One ACTIONS
  run and one B2B run each had a single 503 on a step expecting success and passed when repeated. Runs
  failed in setup when SpiceDB exceeded its deadline, and the in-memory SpiceDB container was killed
  for memory more than once.
- Faults are injected between the real processes: the fixture Shell loses or withholds an owner reply,
  withholds a customer credential or answers an owner as unavailable; a relay drops PostgreSQL's report
  of a completed `COMMIT` to Customer Context; a relay cuts Customer Context's SpiceDB connection; a
  temporary check constraint fails one owner write; one invocation's commit is aged past Core's reply
  window by SQL.
- ACTIONS and DIAG state a 90 s deadline for every route but the ones whose deadline they provoke
  (20 s).
- Observed fan-out of one request (credential exchanges by the edge, owner calls relayed by Shell,
  owners' own calls included): context 2 and 4, Retail profile read 2 and 2, address add 2 and 2,
  Product list over three Products 4 and 10. It is a count, not a load measurement.
- **Served edge probe**, one-off and not committed: the edge was built and run with `ultramodern serve`
  without owners, from a tree with other sessions' unfinished work. The composed receivers mount an
  owner without `server/modern.server.ts`, so only this exercises that guard. A body declared over the
  server's fixed bound, or sent without a declared length, was not read: it was answered at once,
  although it was never finished. A valid JSON body over the route limit got the catalogued 413. A body
  declared within the server bound is read completely before the route limit applies. **A malformed JSON
  body on a change route got a 400 that is not Problem Details** (no code, correlation id or
  `no-store`): the platform BFF handler answers it before any edge code.
- Edge unit tests (146) passed earlier the same day, before the Consent routes; lint, format, semantic
  lint, Effect diagnostics and typecheck passed for the changed test files.
- Not run: the full `pnpm check`, `test:unit`, `test:scripts` and `test:integration`, `pnpm build` of
  the workspace, CI, any deployment or load test.

### Edge defects, 1 December 2026

Code commits `5bb4fb4761`, `e691d1bd27`, `19448a95e1` and `6329165aad`, test commits `044c97cd38` and
`ddad994073`, local developer runs against the branch's throwaway PostgreSQL and SpiceDB; logs are not committed.

- **Malformed JSON.** The edge now parses a JSON body itself, after admission
  ([design](../../architecture/COMMERCE_STOREFRONT_API.md#request-admission)). Composed: a malformed
  change body is the catalogued 400 `REQUEST_INVALID`, 401 without a valid token, and nothing is
  recorded.
- **Served edge probe**, repeated one-off without owners and not committed: a malformed body, and a
  declared body that was never finished, both without a token, were answered at once with the
  catalogued 401, correlation id and `no-store`. So the platform no longer reads a JSON body before
  authentication. The 400 after admission was not exercised on the served build. The build's last
  `deploy` step failed (no release envelope for a workspace revision); the served `dist` was built.
- **Trace context.** Composed: every Shell and owner call of a change stays in its inbound trace, and
  Core's invocation of the change records the trace id.
- **Owner outcomes.** Composed, for a revision conflict and an owner write failure: Customer Context's
  log holds one record with the invocation, the failure code and the correlation and trace ids, and for
  the failure the routine's SQLSTATE and constraint. Both invocations stay `received`. No log of any
  process holds the failed row's value. Unit: the records carry no reason text, argument or statement,
  and a Read's own logs carry its correlation id.
- **Expired session.** Not changed. Composed: a session the provider still returns but the realm
  refuses (past its absolute lifetime, provoked by SQL) is `CUSTOMER_SESSION_EXPIRED`; an expired
  session is `CUSTOMER_SESSION_INVALID`, because the provider reports it like an unknown one.
- Passed on `044c97cd38`, one after another, with another session's test support in the tree (since
  committed in `ca72459c91`): DIAG, ACTIONS, E2E, B2B and TERMS. Passed on `ddad994073`: the
  [composed Consent](../../../apps/shell-super-app/tests/integration/commerce-storefront-consent.test.ts)
  suite, TOKEN, IDENT, PERMCTX and STAFF.
- `pnpm check` on `d548d212ac` failed five steps: two because the channel-edge boundary did not admit
  the new request hook (repaired in `6329165aad`, which admits only that hook, verbatim), two on an
  ignored cache file left by an earlier integration run, and the quality audit on analyzer timeouts.
  All five passed on `6329165aad` with that file moved aside; the whole command was not repeated.
- Every package's `test:unit` on `d548d212ac`: 14441 pass, 13 fail. The 11 Customer Context and 1 Tax
  tests read absent build outputs, as recorded above; 1 Core S3 adapter test timed out and passes
  alone. Channel-ingress generator tests 12/12 on `6329165aad`.
- Not run: the full `test:scripts` and `test:integration`, component and type tests on their own,
  `pnpm build` of the workspace, CI, any deployment or load test.

### Codes, owner records and redaction, 1 December 2026

Code commits `5d73be171c`, `e9e3995c64` and `600d89b796`, test commit `5e45623c8b`; local developer runs
against the branch's throwaway PostgreSQL and SpiceDB, logs not committed.

- **Partial answers.** A successful answer stating a notice or an unavailable section is recorded
  `PARTIAL` with its notice codes; it was recorded `SUCCESS` before. Unit, through the real boundary and
  published read wrapper; no composed assertion.
- **Rates (#1426 AC-08).** Request records can be counted by route, Composition revision and outcome
  class. The platform exports no metrics and no rate view or alert exists in the repository.
- **Edge diagnostics.** The defect and client-limit logs carried no trace identifier although the
  reference said so; they do now. Unit.
- **Leak found and fixed.** Drizzle's query error states every bound value in its message, so a logged
  cause printed them, also when wrapped, in Core, owners and Shell. The message now keeps the statement
  only. Unit through the real Action runtime and Action HTTP seam; a one-off statement against the
  database, not committed, printed no bound value.
- **Owner Read records.** A served, refused or unavailable owner Read left nothing under its correlation
  id. Core's governed-read HTTP seam now logs one record per Read, in every vertical. Composed: Storefront
  Registry, Customer Context, Catalog and Assortment for the context, Product list, address list and a
  refused profile Read; Payment Term Catalog for Counterparty terms; Privacy and Party Registry for the
  Consent list. Market Catalog's records were not asserted.
- **Error codes.** Composed: `ACTION_APPROVAL_REQUIRED` from Core's gate, for an account that may propose
  but not run a saved address addition; `ACTION_INVALID_INPUT` 400, for a blank label the owner trims
  away; `INTERNAL_ERROR`, with the owner's declared internal problem substituted at the Shell relay,
  because no request makes an owner fail unexpectedly.
- **Codes nothing produces.** `ACTION_RATE_LIMITED`: only Customer Context's invitation claim raises
  `invitation_rate_limited`, and no invitation route is published. The grant and revoke Action contracts
  declare that 429, which nothing raises there and the edge's consumer view does not decode.
  `INVITATION_EXPIRED` and `INVITATION_NOT_AUTHORIZED`: no route is an invitation operation, so the edge
  never maps with the invitation wording.
- **Leak scan.** The Counterparty, payment term and
  [Consent](../../../apps/shell-super-app/tests/integration/commerce-storefront-consent.test.ts) suites
  now scan the logs of every composed process and Shell, and their storefront refusals, for tokens,
  sessions, keys and e-mails, and for the Counterparty address values and the consenting persons' names.
  No leak was found.
- Passed on `d9a4856bb0`: DIAG, IDENT, PERMCTX, STAFF, TOKEN and E2E. E2E first failed in the fixture's
  access bootstrap while the SpiceDB container restarted, and passed alone. ACTIONS, B2B, TERMS and the
  composed Consent suite passed on the content committed as `5e45623c8b`.
- Unit: edge 175/175, Core 2237/2237, channel-ingress generator 12/12. Every package's `test:unit` on
  `600d89b796` less its last test change: only the 11 Customer Context tests that read absent build
  outputs failed.
- `pnpm check` on `d9a4856bb0` failed four steps. Formatting: these evidence files, not yet formatted.
  Quality audit: `knip=3`, an unused export and two unused types in Privacy's own Consent files of an
  earlier commit, **still open**. Database access and semantic lint: an ignored bundle cache of
  30 November under Market Catalog; both passed with it moved aside. The whole command was not repeated.
- Not run: the full `test:scripts` and `test:integration`, `pnpm build` of the workspace, CI, any
  deployment or load test.

### Row runs, 1 December 2026, afternoon

Local developer runs against the branch's throwaway PostgreSQL and SpiceDB on a heavily loaded
machine (load average 15 to 100); logs are not committed. Other sessions' availability, price and
commit lookup work, partly uncommitted at the time, was in the tree and in the built processes. These
runs cover the rows that cite them; the other composed suites were not repeated.

- Composed Consent: 1/1, on `ecb8de3185` plus that work.
- Composed Counterparties: 1/1, with the preference publication removed (the content of
  `e720fbbfc2`).
- Composed refusals (`0d36579c80`, strengthened: another representative's existing Counterparty,
  profile, address and grant; row contents of Customer Context and Privacy unchanged): 1/1.
- Composed payment terms: 1/1 alone, with the catalog outage; its first run beside another
  session's suite failed on an occupied port.
- Composed diagnostics (DIAG): 1/1, with another session's uncommitted Core commit lookup in the
  tree.
- Unit: Core runtime loggers 3/3.
- Unit, after the preference left publication (`e720fbbfc2`): edge 179/179, edge contracts 53/53,
  Customer Context payment term consumer view 3/3; edge typecheck.

## Matrix

### Identity and context

| Row   | Status  | Asserted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Missing                                                                                                                                                                                                                     |
| ----- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ID-01 | PASS    | E2E: token from the Shell endpoint, Current Registry application, owner answer; API key and non-access-token assertions refused at the edge. TOKEN: issuance.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | —                                                                                                                                                                                                                           |
| ID-02 | PASS    | E2E: other Tenant, unregistered application and a Channel not allowed are refused. TOKEN: two applications of one Tenant get distinct identities. IDENT: two Current applications of one Tenant: neither client’s secret authenticates the other; each token answers only its own Markets, Channels, Product visibility and list cursors; the other’s Market is 422, B2B on the B2C one is 403, a rewritten application claim is 401; suspension and a disabled key stop only that application.                                                                                                                                 | —                                                                                                                                                                                                                           |
| ID-03 | PASS    | E2E: missing or wrong credential, disabled key, suspended application, inactive module, owner outages. TOKEN: expired and revoked keys; outage is not 401. IDENT: an expired access token is 401 on every route form (the same claims with unchanged times are accepted); a Channel withdrawn after a success is 403 and served again once restored; a Shell that answers 503, or refuses connections, is 503 `AUTHORIZATION_UNAVAILABLE` on every route form, never 401, and records no Action.                                                                                                                                | —                                                                                                                                                                                                                           |
| ID-04 | PASS    | E2E: real portal sign-in; no, forged and signed-out session refused; no Principal in another Tenant; never answered as Guest. `/me`: forged and signed-out session refused. IDENT: no session, an expired, removed or signed-out session and a revoked Principal Auth Binding refuse `/me`, profile, address list and an address add, with no Action recorded; public routes refuse the same session; a portal cookie under another realm’s name and the storefront token as a session are refused. Staff sign-in is a test double, so no live staff session was presented.                                                     | —                                                                                                                                                                                                                           |
| ID-05 | PASS    | E2E: list and detail with the storefront token alone, without Account, login or cookie, and unchanged with a technical session cookie of the visitor; current Catalog and Assortment answers; allowlisted fields; no cookie set; a presented customer session refused.                                                                                                                                                                                                                                                                                                                                                          | —                                                                                                                                                                                                                           |
| ID-06 | BLOCKED | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | #895: the Pricing side and a price composition are committed (`ee25af699c`, `ecb8de3185`), but no price route is published, so there is no storefront proof.                                                                |
| ID-07 | PASS    | E2E: revoking one Permission stops the next request of the same session, others still work. GRANT (owner only): recovery restores nothing. `/me`: a revoked read Permission, then a revoked binding, each drop only their profile (owner routines). PERMCTX: one customer with two bound profiles; an administrator revokes by the published Action (403 without the role) while the session stays live: the next address add, then the next profile read, of that profile alone are refused; neither code is granted again after a new sign-in.                                                                                | —                                                                                                                                                                                                                           |
| ID-08 | PASS    | B2B: `me` names only the representative’s Counterparties of this storefront, with their permissions; each read needs its exact permission on the named Counterparty; another Counterparty’s profile named under this one answers nothing; using a shared address book is not managing it; a published grant opens exactly that permission to a colleague’s live session and the published revocation closes it on the next request; only delegable permissions within the administrator’s own Counterparty; the last access administrator is kept; Retail requests open no Counterparty; reconciliation withholds the subjects. | — (#328 owner acceptance is a separate gate.)                                                                                                                                                                               |
| ID-09 | PARTIAL | E2E: sole eligible and explicit Market, half or unavailable selection refused, owner outage 503. PERMCTX: two B2C and two B2B Markets require a selection and default none; Product reads are 409 until one is chosen; a storefront of two companies names the company at the token endpoint and each token sees only its Markets and profiles; a suspended Market leaves the choice; two Current associations of one seller, Market and Channel are 503 without a Market.                                                                                                                                                      | No published route answers money: the price composition is committed without a route (`ecb8de3185`, #895), so that the Storefront application is no monetary selector cannot be exercised. Needs the published price route. |

### Reads, errors, cache and load

| Row   | Status  | Asserted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Missing                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| RD-01 | PARTIAL | E2E: Catalog list and detail under Assortment visibility; allowlisted fields, exact locale and missing translation notice; sealed cursor traversal; only the recorded active Variant beside a retired and an unreleased one; draft and retired Products absent. CAT: owner readiness. PERMCTX: allowing a Variant combination that no Variant records changes neither detail nor list; the recorded Variants alone are named and no availability is stated.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | No total or safe count of the visible set is published (#1422 asks for page, count and cursor) and the page filling is the implementer's design: product-owner decision (handoff question 4). Variant facts stay identifiers; variant names are decided not to be built.                                                                                                                                                             |
| RD-02 | PARTIAL | E2E: Product, Category, Market-narrowed and storefront-narrowed DENY, retired, draft and unknown Product answer the same 404; omitted ids in no answer or cursor; within the scan budget list pages equal those of a Catalog holding only the visible Products, with no empty page and no cursor after the last one; no applicable rule and Assortment down are 503 without Product data; tampered, foreign and mismatched cursors and other storefronts refused. DIAG: a cursor handed out before a Product was hidden lists only what remains, and that Product’s detail is the ordinary 404.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | When the scan budget ends first, a page still discloses a bound on how many candidates were not listed ([design](../../architecture/COMMERCE_STOREFRONT_API.md#anonymous-product-list-and-detail)), and response timing varies with hidden candidates. Needs the product owner to accept this (handoff question 4) or to ask for another mechanism.                                                                                  |
| RD-03 | PARTIAL | E2E: a visible Product answers its own facts; the only component notice is a missing translation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Price and content components are not published (#895, #1460/#1462), and the availability notice through the storefront is asserted only by the availability work's suite, not rerun here.                                                                                                                                                                                                                                            |
| RD-04 | BLOCKED | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | #895: no published price route.                                                                                                                                                                                                                                                                                                                                                                                                      |
| RD-05 | PARTIAL | Committed by the availability work (`5e94b20a91`, `e6b49b8c2e`, composed suite `0256bdd271`, not rerun for this evidence): the owner Read answers available, shortage and unknown with controlled Catalog and Assortment answers; the storefront answers `INDETERMINATE` with a notice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Production Catalog selection meaning and Assortment `PURCHASE` eligibility are unavailable, so the storefront answers `INDETERMINATE` only; `AVAILABLE` and `UNAVAILABLE` are not observed through the storefront (#874).                                                                                                                                                                                                            |
| RD-06 | PASS    | E2E: Retail profile, address list, detail and defaults; foreign profiles refused alike on profile and list; revoke. `/me`: none, one and several own profiles; sibling company and other Tenant refused alike. DIAG: foreign detail and defaults answer like an unknown profile; another customer’s address under one’s own profile is the same 404 as an unknown one; with Customer Context answering unavailable or stopped, a profile, address list, detail and defaults served just before answer 503 without data. B2B: Counterparty profile, addresses, defaults and access list under the exact permission. TERMS: Counterparty terms under the exact permission; Retail reads its own (empty) terms and another profile is refused. Later, 1 December ([later runs](#row-runs-1-december-2026-afternoon)): composed Consent lists only the customer's own scopes, also in a mixed own and foreign request, refuses a foreign or unknown profile and is 503 without data while an owner it needs is unavailable; with Payment Term Catalog gone, terms it named just before are 503 `CUSTOMER_DATA_UNAVAILABLE`.                                                                                   | — (No owner operation grants a Retail profile a payment term, so a Retail answer holds none and no Retail preference; the term and preference fields are asserted on the Counterparty. #325, #327, #328 and #332 owner acceptance are separate gates.)                                                                                                                                                                               |
| RD-07 | BLOCKED | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | No content or media route; published contract of #1460/#1462 is not consumed.                                                                                                                                                                                                                                                                                                                                                        |
| RD-08 | PARTIAL | ACTIONS and DIAG assert the whole body (code, status, message key, cs-CZ text, retry and recovery members, no other member), headers and challenge for: invalid request, too large, request limit, owner timeout, revision and idempotency conflicts, invalid input (422), saved address reconciliation, permission denied, authentication required, already committed, commit unconfirmed, action unavailable (503 retryable, 504), customer data unavailable and not found, profile access denied, session invalid, Product unavailable and not found. DIAG: a malformed change body is the catalogued 400 after the token and 401 before it ([served probe](#edge-defects-1-december-2026) before authentication only); a session the portal realm refuses is `CUSTOMER_SESSION_EXPIRED`. The composed Consent suite asserts status and code of the consent rejection. [Later](#codes-owner-records-and-redaction-1-december-2026): ACTIONS asserts the whole body for approval required, the 400 invalid input and internal error. E2E, IDENT, PERMCTX and STAFF assert status and code for the application, Market, Assortment, authorization, session, reconciliation and idempotency-key refusals. | Product owner: approval of the `proposed` entries of the error catalogue (handoff question 5) and whether an idle-expired session must be `CUSTOMER_SESSION_EXPIRED` (question 24); today it is `CUSTOMER_SESSION_INVALID`. Nothing published produces `ACTION_RATE_LIMITED` or the invitation codes ([why](#codes-owner-records-and-redaction-1-december-2026)); `INTERNAL_ERROR` is composed only with a substituted owner answer. |
| RD-09 | PARTIAL | E2E: `no-store`; revocation and suspension apply to the next request; cross-Tenant and cross-profile refusal. `/me`: another person’s and another company’s profiles are never listed. IDENT: two applications of one Tenant are answered their own Products and cannot use each other’s cursor. B2B: cross-Counterparty refusal and a revoked grant under a live session. DIAG: an old cursor after a visibility change; customer data not served again while its owner cannot answer. The edge has no cache.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Isolation of an owner-issued Guest purchasing context: the storefront path of the composed availability proof cannot issue one and no price route is published (#895). A technical Guest cookie is only shown to change nothing (E2E).                                                                                                                                                                                               |
| RD-10 | PARTIAL | DIAG: a body at the route limit is judged by its content, one byte over and 1 MiB are 413 with no Action and no address; an over-limit declared length is refused before the token is verified, with no call; with two requests of one client in flight (configured), a third read and a change are 429 with `Retry-After`, reach no owner and are not applied, another Tenant’s application is not limited, and the same key then commits once; a read at its deadline is 504 without data; the observed fan-out of four routes is within their attempt budgets. ACTIONS: deadlines before and after an Action is sent. Served edge probe for reading bounds. Unit: attempt budget and limit configuration. Request rate per client (`d490659ffd`, `bb640c5def`): unit boundary and limit tests.                                                                                                                                                                                                                                                                                                                                                                                                         | No configured number comes from measurement and no downstream load was measured: needs a representative deployment. The request rate and in-flight limits are per instance, not fleet-wide. The request rate is proven by unit tests, not composed. An attempt-budget refusal is not reachable composed.                                                                                                                             |

### Actions, diagnostics and handoff

| Row    | Status  | Asserted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Missing                                                                                                                                                                                                                                                                                                                        |
| ------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ACT-01 | PASS    | E2E: all seven Retail saved address Actions, governed reads, stale revision, foreign profile and revoked Permission. B2B: the seven Counterparty ones with governed reads; use without manage refused. ACTIONS: the change is read back; Core audit of the customer in the selling company, without address values, and one published event; the owner refuses a purpose-ineligible and an unknown default, an equivalent address and an unknown one, saving nothing; a schema-invalid body records no Action.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | — (Audit content was asserted for the Retail add only.)                                                                                                                                                                                                                                                                        |
| ACT-02 | PASS    | The [composed Consent](../../../apps/shell-super-app/tests/integration/commerce-storefront-consent.test.ts) suite, 1/1 on 1 December ([later runs](#row-runs-1-december-2026-afternoon)): the withdrawal goes through the published route to Privacy's own Action once, for exactly the named scope, within the route's local deadline; what staff recorded stays as recorded and no second Consent store exists; the same key answers the same reply, other content conflicts; a foreign or unknown profile, a customer without a storefront, an ended login and unavailable owners change nothing; a binding without the Consent role has no route until the operator backfill.                                                                                                                                                                                                                                                                                                                                                                                                                                                              | — (The binding is made by the owner's Action; production enrollment is not composed. #332 own acceptance is a separate gate.)                                                                                                                                                                                                  |
| ACT-03 | PASS    | B2B, 1/1 on 1 December ([later runs](#row-runs-1-december-2026-afternoon)): Counterparty access granted and revoked by exact permission and scope through the owner's Actions, once per key; only delegable permissions within the administrator's own Counterparty, no implicit permission, the last access administrator kept; wrong scope and a foreign or unknown grant refused. The Payment Term preference is not owner-ready (its Retail Permission is not enabled and no Counterparty preference-only Action exists), so no route changes it (`e720fbbfc2`); the payment term read states a held preference and grants nothing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | — (A preference change is no D24 route until its owner is ready, #332. #328 own acceptance is a separate gate.)                                                                                                                                                                                                                |
| ACT-04 | PASS    | ACTIONS: all seven Retail saved address Actions: the same key and content answer the same reply and add no invocation, event or row; changed content is 409 `ACTION_IDEMPOTENCY_CONFLICT`; one succeeded invocation and one event per key; every key still answers its original reply after later changes; two simultaneous requests of one key commit once. B2B: the same repeat and conflict for the seven Counterparty address Actions and for access grant and revoke.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | — (Consent withdrawal belongs to ACT-02. The payment term preference cannot commit.)                                                                                                                                                                                                                                           |
| ACT-05 | PARTIAL | ACTIONS: a lost owner reply and a deadline after sending are `ACTION_COMMIT_UNCONFIRMED` with one forward, one effect and `retryCommand: false`; a lost PostgreSQL commit report makes Customer Context answer its own `ActionCommitIndeterminate`, passed on with its invocation id, with one committed effect; a deadline before sending is 504 and forwards nothing; a reply past Core’s seven-day window is `ACTION_ALREADY_COMMITTED` with `REFRESH_GOVERNED_READS`. A later repeat answers the original reply without a second effect.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | No published Action can park a proposal. No public commit-resolution operation exists. A repeat after the Retail manage Permission was revoked still answers the original reply (Core design; it adds nothing, a new key is refused).                                                                                          |
| ACT-06 | BLOCKED | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | #326 lifecycle and #1405 delivery; no route.                                                                                                                                                                                                                                                                                   |
| ACT-07 | PASS    | E2E: generic Action paths and an unpublished method answer 404 and record no Action for the customer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | —                                                                                                                                                                                                                                                                                                                              |
| SEC-01 | PARTIAL | E2E: correlation id returned on success and refusal. DIAG: from a correlation id, the edge’s record names route, safe outcome, Tenant, storefront, client, Channel, owner capability and Composition revision for a read, a change, a refused change, an unconfirmed change, its recovery and a refused read; Core’s invocation of a change carries the same id and names the outcome of a committed one; the owner calls of a change carry its inbound trace context and Core records the trace id; for a refused and a failed change Customer Context’s log names the invocation and failure code under the correlation and trace ids, with the failed routine’s SQLSTATE; the same id from another Tenant is recorded under that Tenant. [Later](#codes-owner-records-and-redaction-1-december-2026): owners of followed Reads, Payment Term Catalog, Privacy and Party Registry included, record the Read under the correlation id, a refused one with its failure. Unit: partial answers are recorded as such, and edge defect logs carry the trace id.                                                                                   | A refusal at an owner's principal authentication leaves no owner record, and the edge names one owner capability per route, the last declared, so such a refusal cannot be attributed to its owner (needs a Core change). A deployment's build revision needs a deployment. No metrics export or rate view.                    |
| SEC-02 | PARTIAL | E2E: refusals carry no Party id or address. TOKEN: Shell logs carry no client secret or token. DIAG: across success, refusal, retry, expired session and an owner write failure whose database error holds the row, no log of any of the six processes or Shell and no refusal contains the client secret, access or signed tokens, module keys, session cookie or token, portal password, database or engine secrets, cursor key, customer e-mail or saved address values, the new owner records of that failure included; another Tenant’s request with a known correlation id gets nothing. [Later](#codes-owner-records-and-redaction-1-december-2026): the same scan on the Counterparty, payment term and Consent routes. Unit: a failed database query’s bound values stay out of logged causes, and an edge defect logs reason classes only. Rerun 1 December ([later runs](#row-runs-1-december-2026-afternoon)). Since `666b8495e3` every process on a storefront path logs an unexpected failure without what it states (unit 3/3); access and retention are inventoried in the consumer reference. No trace or metric is exported. | Invitation secrets and Guest tokens have no published route to exercise (#326, #1405; #895), and the anonymous purchasing context reference of the availability path is never issued in a composed run, so it is not in the leak scan. No composed test drives an unexpected defect. Retention periods stay with Privacy #509. |
| SEC-03 | PARTIAL | E2E builds the edge and owners from this branch's release contracts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Needs a deployed Composition with its recorded build and configuration revisions and dependency owners; none exists (no deployment of this branch).                                                                                                                                                                            |
| SEC-04 | PASS    | Handoff content is present and matches the published routes: versioned [route inventory](../../../packages/commerce-storefront-api-contracts/src/route-inventory.ts) with permission, owner operations, request and response fields and errors; [error catalogue](../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts); contract-checked [examples](../../../packages/commerce-storefront-api-contracts/examples/storefront-v1.json) that cover exactly the inventory's routes (contract unit tests 53/53); [consumer reference](../../architecture/COMMERCE_STOREFRONT_API_CONSUMER.md) with context, owners, cache, diagnostics, retention and limits; [handoff](handoff.md) and this report ([runs](#row-runs-1-december-2026-afternoon)).                                                                                                                                                                                                                                                                                                                                                                           | — (Not part of this row: approval of proposed wording is RD-08, a deployment snapshot is SEC-03, measured limits are RD-10.)                                                                                                                                                                                                   |

## Owner gates

**#327 gate: BLOCKED.** RECON proves on real PostgreSQL, through registered Actions: two Retail
profiles reconcile without deadlock, ResourceRefs and a durable alias remain, no Permission is added
or restored, and a restart changes nothing. `APPROVAL` and `CONNECTOR_CORRELATION` publish no
evidence; the test uses a stand-in for both, so a deployment keeps such a case open. On the composed path
(cases opened by the owner routine) `/me` answers `PROFILE_RECONCILIATION_REQUIRED`, and for each
profile of the case the profile read, address list and defaults answer `PROFILE_ACCESS_DENIED` and an
address add `ACTION_PERMISSION_DENIED`, saving nothing: the owner gate refuses before their Read or
Action. A profile outside the case is still served by its own route.

| Owner | Status here                                                                                                                             | Needed from the owner issue                                                 |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| #1417 | Issuer, validator and Registry binding implemented (E2E, TOKEN).                                                                        | The operator command to enrol a client (`2dca6ae40b`) was not run here.     |
| #895  | Pricing side and a price composition committed (`ee25af699c`, `ecb8de3185`); no price route published.                                  | Published route, Pricing adoption proof and Purchasing Context authority.   |
| #325  | Single grant and revoke Actions and recovery proven at owner level (GRANT, BACKF); a single revoke also on the composed path (PERMCTX). | Own acceptance and closure.                                                 |
| #326  | No work on this branch.                                                                                                                 | Lifecycle, delivery, claim, grants.                                         |
| #328  | Counterparty routes published; composed suite B2B passed.                                                                               | Own acceptance.                                                             |
| #332  | Retail Permissions enforced on published routes; payment term read (TERMS) and own Consent composed.                                    | Own acceptance; a payment term preference path when its owner is ready.     |
| #874  | Protected read and availability on Product detail committed; production answers `INDETERMINATE`.                                        | Production Catalog selection meaning and Assortment `PURCHASE` eligibility. |

## Required outputs (#1427 H1–H9)

| Item                    | State                                                                                                                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H1 API inventory        | Present for published routes: [route inventory](../../../packages/commerce-storefront-api-contracts/src/route-inventory.ts).                                                                                                                                  |
| H2 Contracts/examples   | Schemas, [error catalogue](../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts) and contract-checked [examples](../../../packages/commerce-storefront-api-contracts/examples/storefront-v1.json) present; proposed wording unapproved. |
| H3 Authorization matrix | Actor, permission and owner operations per route in the inventory; Retail, B2B and public.                                                                                                                                                                    |
| H4 E2E report           | This document; no committed run output, so expected/observed evidence per route is incomplete.                                                                                                                                                                |
| H5 Dependencies         | Owner gates above and [blocked scope](handoff.md#blocked-scope).                                                                                                                                                                                              |
| H6 Deployment snapshot  | Missing.                                                                                                                                                                                                                                                      |
| H7 Cache/load/privacy   | No edge cache, `no-store`. Bounds, request rate and redaction proven locally; access and retention inventoried; limits unmeasured, no load measurement.                                                                                                       |
| H8 Handoff              | [Handoff](handoff.md); not yet linked from #1427.                                                                                                                                                                                                             |
| H9 Completion gate      | **Not met.**                                                                                                                                                                                                                                                  |
