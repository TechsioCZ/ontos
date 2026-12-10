# Storefront REST API — findings left unfixed because the REST interface is frozen

- **Source:** [ADR-0034 spec vs code audit](storefront-rest-api-adr-0034-spec-vs-code-audit.md) (branch `feat/storefront-rest-api`, `a1857c4e0e`, 2026-12-09) and the verification report [storefront-rest-api-audit-verification.md](storefront-rest-api-audit-verification.md).
- **Rule (product owner, 2026-12-09):** the REST interface cannot be changed. One exception, decided the same day: the OpenAPI document may state the request headers and the Bearer security the edge already enforces (audit T2-4, T2-5; done, runtime unchanged).
- **What a row means:** the code does what the second column says, the audit calls it a deviation, and fixing it would change what a storefront client observes. None of it was changed. The ADR text (amended, accepted by the product owner) and the consumer doc describe each as built.
- **What a fix needs:** an amendment of ADR-0037 and a versioning decision by the product owner, for every row. The owner column names who would have to act.
- **Pinned by:** the tests of this remediation fail on any change of these answers, so none can change by accident: `verticals/commerce-storefront-api/tests/unit/storefront-rest-conventions.test.ts` (conventions, with every deviation in an explicit allow-list), `storefront-wire-characterization.test.ts` (wire answers), `storefront-header-characterization.test.ts` (headers). A row says "not pinned" where no test holds it.

## Edge decides or computes what the owner should

| Finding | Code today | A fix would change on the wire | Owner | Pinned by |
| --- | --- | --- | --- | --- |
| T2-2 | The consent change answers `ETag` = `If-Match` + 1; Privacy returns no revision. | The `ETag` value of a repeat after later changes (today possibly wrong). Needs Privacy to return its revision. | Privacy owner | wire: "Retail consent change" |
| T2-3 | The payment-term preference set/clear answers 412, 422, no-op and `Idempotent-Replayed` itself before the owner sees the key. | Status of repeats (saved reply instead of 412), `ACTION_IDEMPOTENCY_CONFLICT` for a key reused for another term, replay marker. | Commerce / Retail payment-term owner | `content-and-change-routes.test.ts` (preference set, clear) |
| T3-9 | The edge withholds Content units that name hidden Products (2 Assortment batches of 50). | Which Content entries a page holds. | Content / Assortment owners | not pinned |
| T3-10 | A Content list or change page can be shorter than `limit` and still carry a cursor or `complete:false` (reproduced in the verification report; the owner may legally end a set page early). | Page contents, or a new `503` rule like the Product list. | Content owner / PO | not pinned (verification report, appendix A) |
| T3-12 | The edge fills a missing `evaluatedAt` with the operation time; `taxBasis` is an edge constant. | A price answer's `evaluatedAt`. | Pricing owner | not pinned |
| T3-13 | The acceptance answer drops owner permissions the public contract cannot name. | The permissions listed in the answer, or an unavailable problem. | Customer Context owner | not pinned |

## Status codes, headers and `Location` as built

| Finding | Code today | A fix would change on the wire | Owner | Pinned by |
| --- | --- | --- | --- | --- |
| T2-6 | The access-grant `POST` answers `201` + `Location` also for `ALREADY_ACTIVE` and `CONFLICT`. | The success status per outcome (200 / 409). | PO | conventions + wire: "Counterparty access grant" |
| T2-8 | Only 16 of 23 change routes ask the owner first whether the change is recorded. | The recorded / held-open / never-recorded split on 6 routes. | PO | conventions: the 16 lookup routes |
| T2-9, T3-29 | `Idempotent-Replayed` is sent on 16 lookup routes, the acceptance and the preference set; never on invitation create/deliver/revoke, preference clear or consent change (consent change declares it and never sends it). | The header on those routes. | PO | conventions + wire |
| T2-10, T3-19 | `Location` of an invitation create and resend (no `scope` query), of a grant, and of a delivery does not address a readable resource; address add answers `201` for `REUSED`. | `Location` values and the `201`. | PO | wire: "Counterparty invitation changes"; conventions |
| T3-20 | `PUT …/consents/{consentId}` for `GIVEN` on a given consent is `404`; no readable versioned consent resource, so `If-Match` has no `ETag` source. | Verb, status or a new `GET`. | Privacy owner / PO | conventions: `etag` declared on 9 reads |
| T3-21 | Invitation acceptance is `PUT …/acceptance`, not `POST …/acceptances` → `201`. | Verb, path, status. | PO | conventions |
| T3-22 | A replayed stale change answers `409`, its first send `412`; the catalogue keeps dead `409` statuses and `ACTION_IDEMPOTENCY_CONFLICT`. | Statuses, the OpenAPI error list. | PO | conventions; `change-semantics.test.ts` |
| T3-23 | Every operation declares the same 13 error statuses; error-only headers are declared nowhere. | The OpenAPI document and its baseline. | PO | OpenAPI drift test |
| T3-25 | A wrong method on a published path answers `404` with an empty body and no content type (not `405`, not `problem+json`; verified). | Status, body, `Allow`. | PO | `commerce-storefront-api-readiness.test.ts:81-87` (status only) |
| T3-26 | Singular segments (`me`, `context`, `acceptance`, `payment-term-preference`, `availability`, `price`, `billing`, `delivery`) and required `scope` selector on invitation read, delivery and revoke. | Paths. | PO | conventions |
| T3-28 | The preference `If-Match` is the `ETag` of `GET …/payment-terms`, a different URL. | The validator source. | PO | not pinned |
| T3-30 | `Idempotent-Replayed: true` is set before the forward, so a `429`, `503` or `504` after a recorded lookup also carries it. | The header on those answers. | PO | wire: "Idempotent-Replayed when a recorded change is forwarded" |
| T3-31 | A committed change whose saved reply is gone answers `409 ACTION_ALREADY_COMMITTED`; the idempotency key is scoped per owner Action; a deadline before the change is sent answers `504` `retryable:false`. | Statuses, `retryable`, key scope (partly Core). | Core owner / PO | partly `change-semantics.test.ts` |
| T4-7 | `POST …/invitations` also answers `200 ALREADY_PENDING`. | The status; the owner matches only by contact. | PO | conventions + wire |
| T4-12 | Operations declare `412` / `428` / `409` / `ETag` where they cannot occur; `If-Match` is parsed and validated on every change route though six never use it. | OpenAPI statuses, `400` for malformed tags. | PO | conventions (allow-list) |

## Platform surface and owner gaps

| Finding | Code today | A fix would change | Owner | Pinned by |
| --- | --- | --- | --- | --- |
| T4-8 | The platform serves its own whole-edge document at `/commerce-storefront-api-api/openapi.json`, `200` without a token, 49 operations, no security scheme. The ingress exposure is unknown. | What the deployment serves. | PO | not pinned |
| T3-15 | The acceptance throttle is per (Tenant, company, invitation, claimant); the sixth wrong secret in 15 minutes answers `429`; an unknown invitation never does. The amended ADR says so. | A `429` where `404` is answered; needs an owner migration. | Customer Context owner | not pinned |
| T3-16 | **FIXED in 811b7c074a; no longer open.** The acceptance route redeemed the secret and wrote the invitee role and Core admission before the module-state gate. | Nothing: the route now asks the claim Action's module-state gate first (`verticals/commerce-customer-context/api/accept-counterparty-access-invitation-server.ts`, seam `moduleStateGate` in `src/invitation-acceptance/accept-invitation.ts`); a disabled Customer Context answers the same forbidden/unavailable problem as before and leaves no redemption or admission. The enrollment journey has the same shape (audit L2-06) and is still open. | Customer Context owner | `counterparty-invitation-acceptance.test.ts` (`redeems nothing and admits nobody while the module state refuses`, and the unchanged `commit, admit, claim` order) |
| T2-7 (b) | Handlers still repeat their `channels: [...]` literal. The gate `scripts/channel-ingress-boundary.mts` requires the literal form; the literal is compared with the definition when the handlers are built. | No wire change; needs the gate's expression changed. | Repository tooling | `channel-route-table.test.ts` |

## Not in this register

- **Fixed or documented without a wire change:** T2-1, T2-4, T2-5, T2-7 (a), T2-11, T2-12 (the PASS stands), T3-1 to T3-8, T3-11, T3-14, T3-17, T3-18, T3-24, T4-1 to T4-6, T4-9 to T4-11, T4-13. See ADR-0034, ADR-0035 and ADR-0037 "As built", the two architecture docs and the evidence under `app/docs/evidence/1412/`.
- **Disproved by the verification:** the premise of T3-8 (no shop portal role holds the ICO-facts capability). The old behaviour in T4-4 was a refusal of malformed input too, not a fallback.
