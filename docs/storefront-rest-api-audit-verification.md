# Storefront REST API audit: verification of the "Not verified" items

Lane `srar-06-verify-unverified` of the audit remediation. It settles the items that
[the audit](storefront-rest-api-adr-0034-spec-vs-code-audit.md) lists under "Not verified" and could not decide from
reading alone. The branch audited is `feat/storefront-rest-api` at `a1857c4e0e`; every file and line below is at that
commit.

Rules of this lane: the Storefront REST interface is frozen, so nothing in application code or in the test suite was
changed. Probes ran as throwaway tests that were copied next to the existing ones, run, and deleted again
(`git status` is clean apart from this document); their text is in the appendix where a result depends on it. GitHub
issue text (#326, #332, #1405, #1427) is out of scope and was not read.

No DB-backed suite was needed: every item was decided from code, SQL text, the framework source or an in-process test
harness (the same harness the existing `commerce-storefront-api-readiness.test.ts` and
`counterparty-invitation-acceptance.test.ts` use). No container was started.

## Result table

| Item | Claim | How checked | Result | Evidence |
| --- | --- | --- | --- | --- |
| T3-10 (list) | A Content list page can be shorter than `limit` and still carry `nextCursor` | Read the owner Read and the edge; ran a failing-on-purpose test against the real `answerList` with a scripted owner | **CONFIRMED** | Owner fills a set page to `limit` whenever more rows exist (`published-content-set.read.ts:173`, `limit + 1` rows) unless the 4 MiB answer budget ends it earlier (`:177`, `:180`; `answer-size.ts:14`). The edge then drops entries without refilling (`contents-ingress.ts:323`) and seals the owner's cursor (`:317-318`). Reproduced: owner page of 3 with a cursor, one entry naming a hidden Product → edge answers **2 entries + `nextCursor` + `complete:false`** (appendix A) |
| T3-10 (feed) | A change page can be shorter than `limit` while `complete:false` | Same | **CONFIRMED** | Owner always fills a feed page to `limit` when more exist (`content-changes.read.ts:94-95`, `limit + 1` rows, `complete = rows.length <= limit`). The edge drops hidden `SELECTION_CHANGED` entries (`contents-ingress.ts:380`) and passes `complete`/`nextPosition` through (`:381-382`). Reproduced: owner 3 changes, `complete:false` → edge **2 changes, `complete:false`, `nextPosition:4`** (appendix A) |
| T3-10 (premise) | "Owner pages always fill to `limit` first" | Read the owner | **REFUTED as a general rule** | The set read can end a page early by its byte budget and still sets the cursor (`published-content-set.read.ts:177-190`); the owner contract says so: "A page may hold fewer … only `nextCursor` says whether more remain" (`published-content-set.ts:17-19`). A short page with a cursor is therefore contract-legal, only its *cause* (withheld entries) is observable. The feed owner does fill |
| T4-9 | ADR-0037 D7 "published Content" covers the change feed | Read ADR-0037, the Storefront API doc and the Content handoff | **CONFIRMED by D7's general clause, NOT by its named list** | D7 (`docs/adr/0037-storefront-api-is-rest-defined-by-effect-httpapi.md:59-62`): "Every route a storefront needs whose owner capability exists on `main` is defined, including published Content, Counterparty invitations, the Retail payment-term preference and Retail consents". The feed and the list are not named. The Content handoff makes the feed part of the consumer's recovery (`CONTENT_HANDOFF.md:52-54`: read `published-content-set`, then `content-changes`), so the storefront needs it and its owner Read exists. Wording for lane 04: say "published Content, its discovery list and its change feed" |
| T3-16 | The acceptance secret is redeemed and the invitee role written while Customer Context is disabled for the Tenant (**FIXED in 811b7c074a**; the result below describes the code before the fix) | Traced every gate in front of the route; ran the existing acceptance harness with a refusing claim Action | **CONFIRMED** (by code, and the ordering by test) | The Customer Context route has only a schema-error middleware (`shared/invitation-acceptance/acceptance-api.ts:177-210`) and no module-state call (`accept-counterparty-access-invitation-server.ts`, whole file). Order is fixed: redemption transaction commits (`accept-invitation.ts:165-248`), then `admitRecipient` writes the Core portal role (`:250`, server `:155-163`), then the claim Action runs and only there does `moduleEntrypointGateway.check` run (`runtime.ts:1737-1743`) — pinned by the existing test's event order `commit, admit, claim` (`counterparty-invitation-acceptance.test.ts:238`). Nothing earlier checks CC's Tenant state: the edge gate checks only the Storefront API's own entrypoint (`channel-gateway.ts:289-304`, `:689`, entrypoint `commerce.storefront-api.api.invitation-acceptance`), and Shell's issuer checks the installed catalog and that the company is active, not the Tenant's module state (`external-identity/index.ts:1093-1096`). A refused claim leaves the committed redemption and admission in place (appendix B). The enrollment journey has the same shape (audit L2-06) |
| T3-15 (constant) | Five wrong secrets end in `429` | Read the redeem routine | **CONFIRMED, with an off-by-one in the wording** | `v_new_count >= 5` blocks for 15 minutes (`20260909134514…/migration.sql:474`); the block is only read at the *next* attempt (`:429-435`), which returns `RATE_LIMITED` → `invitation_rate_limited` (`accept-invitation.ts:110`) → `429`. The fifth wrong secret still answers the neutral `404`; the **sixth** within 15 minutes answers `429`. The routine is not redefined by a later migration (`grep` finds it in this one migration only) |
| T3-15 (unknown) | An unknown invitation never reaches `429` | Read the routine and its TS mapping | **CONFIRMED** | `IF NOT FOUND THEN RETURN` before any attempt row exists (`migration.sql:396`, `:403`); the empty result maps to `invitation_claim_proof_invalid` (`invitation-claim-authority-persistence.ts:764-766`) → refusal `NOT_FOUND` (`accept-invitation.ts:103-117`). The attempt row is keyed (tenant, legal entity, invitation, claimant) (`migration.sql:408-414`), so the budget is per customer **per invitation** and a customer can try five secrets on every invitation it can name |
| T4-8 | `/commerce-storefront-api-api/openapi.json` is reachable without a token and lists the edge | Mounted the platform route in the readiness harness (`openapi: { path: '/openapi.json' }`, as `modern.config.ts:20-22` configures) and requested it | **CONFIRMED** | `GET /openapi.json` with no `Authorization`: **200**, `application/json`, 566 358 bytes; with a bogus bearer the same. 36 paths / 49 operations: the 35 paths / 48 operations of the committed `openapi/storefront-v1.json` plus `/commerce-storefront-api/readiness`; it is not the committed document: `info.title` is `"Api"` (committed: `OntOS Storefront API`), `securitySchemes` is `{}`. The route is a plain router add outside HttpApi (`bff-effect/dist/esm-node/effect/handler/openapi.mjs`: `HttpRouter.add('GET', path, jsonUnsafe(OpenApi.fromApi(api)))`), so none of the edge's authentication runs. `reference-topology.json:7376` already names it (`"openapi": "/commerce-storefront-api-api/openapi.json"`), so "not named anywhere" is wrong: it is named in the topology only. Whether the deployment's ingress forwards that path to the public internet is not decidable from the repository: **UNVERIFIED** |
| T3-25 | Body type and content type of the framework `404` for a wrong method on a published path | Same harness: `POST /storefront/v1/products` (with and without JSON body), `DELETE /storefront/v1/context`, `GET /storefront/v1/nope` | **CONFIRMED: status 404, empty body, no `Content-Type`, no `Allow`** | Appendix C. The platform middleware returns the handler's response unchanged (`plugin-bff-extensions/dist/esm-node/effect-server/index.mjs`, `if (404 === response.status && enableHandleWeb) next()`; `enableHandleWeb` is set nowhere in the repository and the plugin treats it as off when unset), so a production server answers the same. So the framework `404` is **not** `application/problem+json` and not `405`. End to end through a real Modern.js server was not run |
| T3-8 | Any shop portal role holds the ICO-facts capability | Read the three Customer Context portal roles and Core's role declaration rule | **REFUTED: no shop portal role holds it** | Capability `commerce.customer-context.customer-profile-organization-ico-facts.read` (`customer-profile-organization-ico-facts.read.ts:29`, subject `rights`, caller `privacy`). It is in none of `RETAIL_CUSTOMER_PORTAL_ROLE`, `COUNTERPARTY_INVITEE_PORTAL_ROLE`, `COUNTERPARTY_CUSTOMER_PORTAL_ROLE` (`portal-access/portal-roles.ts:20-150`), and a module can declare only its own capabilities in a role (`core-runtime/src/access/portal/portal-role.ts:43-48`); the only other roles are Pricing's and Privacy's, which cannot name a Customer Context capability. `grep` for the key finds only the declaration, the catalog, the registered-workload caller table and fixtures. Limit: a tenant administrator could still compose a custom role with it; that is staff authority, not a shop role |
| T4-4 | Old behaviour of `ONTOS_PRIVACY_PRE_VERIFICATION_BINDING_POLICIES` on malformed input | `git log`/`git show` of the file; ran the pre-change expression | **CONFIRMED, and the commit message is misleading** | Before `7e1d09d2a8` the code was `Config.schema(fromJsonString(Array(Policy)), KEY).pipe(Config.withDefault([]))` mapped to `operation_context_unavailable`. Effect's `withDefault` replaces only an *absent* value; validation errors propagate. Run on the old expression (`Effect 4.1.4`): unset → `[]`, empty → `[]`, **whitespace-only → fails, unresolved `${…}` → fails, malformed JSON → fails, wrong shape → fails**, valid → value. So malformed input already refused both operations before; the commit message's "instead of falling back to no policy" describes no old behaviour. The **actual change** is the opposite direction: whitespace-only and an unresolved `${…}` reference now mean *no policy* (`pre-verification-binding.service.ts:55-66`) |
| T3-25 / T4-8 cross | Existing suites still pass at the base | Ran them | **PASS** | `commerce-storefront-api` `test:unit`: 394 passed, 0 failed. Customer Context `counterparty-invitation-acceptance` + `customer-delegation-surface`: 16 passed, 0 failed |

## What each confirmed defect needs

| Item | Defect | Would fixing it change the REST interface? | Disposition |
| --- | --- | --- | --- |
| T3-10 | A short page with a cursor (or a feed page short with `complete:false`) tells a storefront that entries were withheld; Content has no complete-or-503 rule like Products' AD-5 | **Yes.** Any fix changes a served answer: refilling the page changes which entries a page holds and its cursor, answering `503` changes a status, hiding the signal changes `complete`/cursor semantics. The shape itself is contract-legal (owner and edge both say a page may hold fewer) | Frozen register of lane 07; ADR/doc wording for lane 04/05: state that a Content page may be short while it has a cursor and that nothing says why |
| T4-9 | ADR-0037 D7 does not name the list or the feed | No (wording only) | Lane 04 amendment text, see result row |
| T3-16 | The acceptance route redeems the secret and writes the invitee role before any module-state check of Customer Context | **No.** The same refusal is already the answer today: the claim Action's `ModuleStateDeniedError`/`ModuleStateCheckUnavailableError` already map to `forbidden(code)`/`unavailable` in the route's own problem mapper (`accept-counterparty-access-invitation-problems.ts:160-164`). Checking earlier answers the same status and code and only stops the leftover writes | **FIXED in 811b7c074a** (see the proposal section below) B1 (review of lane 09): the module-state gate now runs inside the redeem transaction after the replay read and before the redemption routine, so a repeat of an already accepted invitation is answered as before (200, `REPLAYED`/`ALREADY_ACCEPTED`) while the Tenant's Customer Context is read-only, deprecated, suspended or inactive, and a first acceptance still redeems and admits nothing there (it supersedes "first step" above). B2 (review of lane 09): `prepareOperationIntrinsicState` is not exported from core-runtime, which stays unchanged, so a unit test now fails if the manifest ever declares an intrinsic dependency for Customer Context, because the pre-gate prepares its snapshot without them. |
| T3-15 | The throttle is per (customer, invitation) and an unknown invitation never reaches `429` | **Yes** (a `429` where `404` is answered today, or a new per-customer counter that changes who gets `429`); it is also an owner migration, and forward-only migrations are out of scope for this remediation | Frozen register of lane 07. The mechanics doc already lists it as an accepted leftover; the ADR amendment text should say "five wrong secrets for one invitation, from one customer" |
| T4-8 | A second, unauthenticated OpenAPI document is served | Removing or protecting it would change what the deployment serves (a path stops answering `200`); it is outside the committed `/storefront/v1` document but inside the published surface | Decision for the product owner; not a candidate for a silent fix. Lane 04 wording: the topology names it, the ADR does not |
| T3-25 | The framework `404` is empty, not `problem+json` | **Yes** (a `404` body and a `Content-Type` would be added, or a `405` with `Allow`) | Frozen register of lane 07; doc wording for lane 05: say the empty framework `404` is not problem+json |
| T3-8 | None (a wrong reason in a comment and in the ADR sentence) | No (wording) | Lane 04/05: the reason is the `rights` capability that no shop role holds plus the handler guard, not "only registered workloads" |
| T4-4 | The wiring commit's message misdescribes the old behaviour | No (history) | Lane 04/05: describe the real change (whitespace and unresolved reference are now no policy; malformed input refused before and after) |

### Proposed fix for T3-16 (FIXED in 811b7c074a)

**Applied** by lane 09 on 2026-12-09 (product owner approval): the gate runs inside `acceptCounterpartyAccessInvitation` as its first step, through the seam `moduleStateGate`, which `accept-counterparty-access-invitation-server.ts` binds to `ModuleEntrypointGateway.prepareSnapshot(claimPrincipal, [claim entrypoint])` and `check`. The gateway is provided to the acceptance handler in `api/index.ts` (one added layer, `moduleEntrypointGatewayLive`, the one the Action runtime runs on). Customer Context declares no intrinsic dependencies (`vertical.manifest.ts`, `intrinsic: []`), so the claim's own snapshot and this one cover the same module keys. The proposal as written follows.

Behind the frozen interface, one owner-side todo for the operator:

1. In `verticals/commerce-customer-context/api/accept-counterparty-access-invitation-server.ts`, after the principal is
   authenticated (`:97-100`) and before `acceptCounterpartyAccessInvitation` (`:152`), run the same module-state check
   the claim Action runs at `packages/core-runtime/src/actions/runtime.ts:1737-1743`: take `ModuleEntrypointGateway`,
   `prepareSnapshot(scope, [claimCounterpartyAccessInvitationAction.descriptor.entrypoint], …)` and `check(snapshot,
   claimCounterpartyAccessInvitationAction.descriptor.entrypoint)`, with `ModuleStateDeniedError` and
   `ModuleStateCheckUnavailableError` mapped by the existing `mapAcceptCounterpartyAccessInvitationProblem`
   (`accept-counterparty-access-invitation-problems.ts:160-164`).
2. Test first, as a new unit test next to `counterparty-invitation-acceptance.test.ts`: with the gate refusing, no
   redemption routine is asked and `admit` never runs; with the gate allowing, the event order of the existing test is
   unchanged. The existing pin test stays green.
3. Edge effect: none. The edge forwards the owner's `403`/`503` already; the lane-01 freeze tests must pass unchanged.

Risk to check before applying: the module-state check needs the Customer Context module scope exactly as the Action's
`scope` argument (`runtime.ts:1737`); take it from the same principal the claim uses (`claimPrincipal`).

## Notes for lanes 04, 05 and 07

- **Lane 04 (ADR text):** T3-15 wording ("five wrong secrets for one invitation; the sixth answers `429`"); T4-9
  (D7 names neither the list nor the feed; the general clause covers them); T4-8 (the topology names the platform
  OpenAPI route); T3-8 (reason of the "exactly one operation" claim); T4-4 (old and new behaviour).
- **Lane 05 (docs):** T3-25 (empty `404`, not problem+json); the short-page/cursor behaviour of Content (T3-10);
  T4-4 history.
- **Lane 07 (frozen register):** T3-10, T3-15, T3-25, T4-8 (decision). T3-16 is **not** frozen; it was fixed in 811b7c074a.

## Appendix A: failing-on-purpose test for T3-10 (not in the suite)

Placed temporarily as `tests/unit/zz-srar06-throwaway.test.ts` in `verticals/commerce-storefront-api`, run, deleted.
It is the head of `content-and-change-routes.test.ts` (lines 1-392: fixtures, `run`, `productListing`) with
`ONTOS_STOREFRONT_CURSOR_KEY: Buffer.from(new Uint8Array(32).fill(7)).toString('base64')` added to the route-limits
`ConfigProvider`, `answerList` imported, and:

```ts
const setRead = '/content-api/reads/published-content-set';
const changesRead = '/content-api/reads/content-changes';
const withAead = Effect.provide(Aead.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto)));
const withdrawnEntry = (product: string, n: number) => ({
  contentId, language: 'cs-CZ', outcome: 'SELECTED_WITHDRAWN',
  use: { subject: catalog('product', product), useKey: `use-${n}` }, variantId,
});
const visibility = () =>
  Response.json({ channel: 'B2C', disclosableProductIds: [shownProduct], marketId: tenantId, outcome: 'EVALUATED' });

it.effect('LIST: owner fills the page to limit=3 with a cursor; one entry names a hidden Product', () =>
  Effect.gen(function* listShort() {
    const { result } = yield* run((channel) => answerList({ query: { limit: 3 } }, channel).pipe(withAead), {
      [productListing]: visibility,
      [setRead]: () => Response.json({
        changePosition: 42,
        entries: [withdrawnEntry(shownProduct, 1), withdrawnEntry(hiddenProduct, 2), withdrawnEntry(shownProduct, 3)],
        nextCursor: { changePosition: 42, language: 'cs-CZ',
          predicateRef: 'commerce.content.published:v1|TENANT||||*|*',
          subjectKey: `commerce.catalog.product|${shownProduct}`, useKey: 'use-3' },
        traversalFinished: false,
      }),
    });
    const page = 'answer' in result ? result.answer : undefined;
    expect(page?.entries.length).toBe(3); // FAILS: 2, with nextCursor set and complete:false
  }),
);

it.effect('CHANGES: owner fills the page to limit=3, complete=false; one change names a hidden Product', () =>
  Effect.gen(function* changesShort() {
    const sel = (position: number, product: string) => ({
      changePosition: position, kind: 'SELECTION_CHANGED', language: 'cs-CZ', target: { kind: 'TENANT' },
      use: { subject: catalog('product', product), useKey: 'product-description' }, variantId, contentId,
    });
    const { result } = yield* run((channel) => answerChanges({ query: { after: 1, limit: 3 } }, channel).pipe(withAead), {
      [productListing]: visibility,
      [changesRead]: () => Response.json({
        changes: [sel(2, shownProduct), sel(3, hiddenProduct), sel(4, shownProduct)], complete: false, nextPosition: 4,
      }),
    });
    const page = 'answer' in result ? result.answer : undefined;
    expect(page?.changes.length).toBe(3); // FAILS: 2, complete:false, nextPosition 4
  }),
);
```

Observed: `LIST {"entries":2,"hasCursor":true,"complete":false}` and `CHANGES {"changes":2,"complete":false,"next":4}`; both
assertions fail with `expected 2 to be 3`.

## Appendix B: T3-16 ordering probe

This probe describes the code before 811b7c074a. After the fix the gate is asked before the redemption, so with a refusing module state the events are empty (`counterparty-invitation-acceptance.test.ts`, `redeems nothing and admits nobody while the module state refuses`); with the gate allowing, the order below is unchanged.

The existing acceptance test file plus one throwaway case, run and deleted: the claim Action refuses after the secret
was verified (any claim refusal stands in for the module-state refusal, whose tag differs but whose position in the
sequence is the same):

```ts
it.effect('a claim refused after admission leaves the redemption committed and the admission written', () =>
  Effect.gen(function* () {
    const world = worldOf({
      claimFailure: new CounterpartyAccessContractViolation({ code: 'permission_not_delegable', reason: 'stand-in' }),
      recipientDigest: yield* releasedTo(invitedAddress),
    });
    yield* accept(world).pipe(Effect.flip);
    expect(world.events.slice(-3)).toStrictEqual(['commit', 'admit', 'claim']); // passes
  }),
);
```

No `rollback` event follows `admit`: nothing undoes the Core admission when the claim is refused.

## Appendix C: framework `404` and OpenAPI probes

Harness: `createEffectBffTestHandler` as in `commerce-storefront-api-readiness.test.ts`, with
`openapi: { path: '/openapi.json' }` added to mount the platform document the way the server plugin does from
`modern.config.ts`.

```
POST   /storefront/v1/products        404  content-type: -  allow: -  body: ""
POST   /storefront/v1/products {}     404  content-type: -  allow: -  body: ""
DELETE /storefront/v1/context         404  content-type: -  allow: -  body: ""
GET    /storefront/v1/nope            404  content-type: -  allow: -  body: ""
GET    /openapi.json                  200  application/json  566358 bytes  no Authorization
GET    /openapi.json (Bearer x)       200  same
```

Document: `openapi 3.1.0`, `info {title:"Api", version:"0.0.1"}`, 36 paths / 49 operations (the committed document has 35 / 48),
one path outside `/storefront/v1` (`/commerce-storefront-api/readiness`), `components.securitySchemes` `{}`.

## Appendix D: T4-4 old expression, run on Effect 4.1.4

Script (scratch, outside the repository): the pre-`7e1d09d2a8` expression with a one-field stand-in for
`PreVerificationBindingPolicySchema` (the default handling does not depend on the element schema).

```
unset          OK []
empty          OK []
whitespace     FAILS ConfigError(SchemaError(Expected a valid JSON string …
unresolved     FAILS ConfigError(SchemaError(Expected a valid JSON string …   (value "${migrator_x}")
malformedJson  FAILS ConfigError(SchemaError(Expected a valid JSON string …
wrongShape     FAILS ConfigError(SchemaError(Missing key …
valid          OK [{"a":"x"}]
```

## Still unverified after this lane

- Whether the deployment's ingress exposes `/commerce-storefront-api-api/openapi.json` publicly (T4-8): not decidable
  from the repository.
- The framework `404` through a real running Modern.js server (T3-25): decided on the dispatch handler and the plugin
  source; the plugin passes the response through unchanged.
- T3-16 on a composed database stack with Customer Context actually disabled: decided by code reading and the unit
  harness's event order; no composed run was made. After the fix (811b7c074a) the unit test pins that a refusing gate asks no
  redemption routine and never admits; the composed acceptance suites were not run by lane 09.
