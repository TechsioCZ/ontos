# D24 acceptance package — #1412 / #1427 (2 December 2026)

**State: of the 30 matrix rows, 24 are PASS, none is FAIL and 6 are BLOCKED and out of D24's scope (ID-06, RD-03, RD-04,
RD-05, RD-07, ACT-06); every other row is PASS. ACT-02 was re-graded to PASS on 8 December 2026: the Product Owner's
order of that day brought it back into D24's scope, and it is implemented and composed. D24 acceptance requires every row in D24's scope to be PASS
([Acceptance of D24](acceptance.md#acceptance-of-d24)).** Statuses are the #1427 model's: PASS, FAIL, BLOCKED, not run.
Preparing a contract for an owner does not change a row's status. On 3 December 2026 the Product Owner (the user, in chat)
decided that what is out of D24's scope does not block acceptance and that RD-10, SEC-03 and SEC-04 are accepted without
a deployment (PASS, with a caveat in each row). 1 of 15 sub-issues is fully met
(#1415, a decision); 14 are partial. Nothing is on `main`; the branch `feat/d24-commerce-storefront-api` is pushed and
pull request #1826 is open, not merged. Evidence: [acceptance](acceptance.md), [roll-ups](rollups.md), [handoff](handoff.md).

## What was run on this tree

[Run output of 2 December 2026](run-output/2026-12-02.md) is the only source for which suites and checks ran on which
revision and what each answered. This package and the other evidence documents quote no result from memory; where
they name a suite they name the test file, and the status of a row follows the run output once the re-grade of the
rows has read it.

- Composed suites are sensitive to machine load: under a load average of 16 the price suite twice answered
  `INDETERMINATE` (an owner read timed out into the retry budget) and passed unchanged on the next run. Run them one
  at a time.
- The composed suites of this branch are the `commerce-storefront-*` files under
  `apps/shell-super-app/tests/integration/`, plus the token endpoint and external identity suites. The earlier consent
  suite and the staff-visibility suite are not among them: both moved out with their code (AD-6, AD-7). Since
  8 December 2026 a new composed suite, `commerce-storefront-consent`, proves the own Consent routes (ACT-02).
- One agent security review of the whole diff (not a person's): no cross-customer, cross-Tenant or cross-profile
  leak; its findings are recorded as open risks in the [handoff](handoff.md#residual-security-risks).

## Before #1412 can be accepted

1. Approvals and reviews, as they stand (none is posted on GitHub):
   - [ADR-0034](../../../../docs/adr/0034-commerce-storefront-api-edge.md): approved by the user as Product Owner on
     2 December 2026 (chat instruction in the implementing session).
   - [ADR-0035](../../../../docs/adr/0035-delegation-for-signed-in-shop-customers.md): accepted, reduced to the Pricing
     relay. Approved by the user as Product Owner on 3 December 2026 (status `accepted`); no separate person has
     security-reviewed the relay, and the residual risks in the ADR stay open. Its three amendments of 8 December 2026
     (Customer Context to Payment Term Catalog, Customer Context to Party Registry, Privacy to Customer Context) and
     the [ADR-0034](../../../../docs/adr/0034-commerce-storefront-api-edge.md) amendment on the operation-bound
     assertion for invitation acceptance were signed off by the Product Owner on 8 December 2026 (chat approval in the
     implementing session); a Product Owner sign-off, not an independent security audit. The operator's opt-in grants
     stay the production switch.
   - [ADR-0036](../../../../docs/adr/0036-display-price-before-a-cart.md): approved by the user as Product Owner on
     3 December 2026 (status `accepted`); the display price is display-only, not an owner-verified Guest.
   - Catalog's 5 to 10 minute validity lease (ADR-0036) needs a review by the Catalog owner.
2. Product-owner answers: each of the handoff questions names who answered it. Apart from the issuer approval
   (ADR-0034), every answer is the requester's, and no record shows that "the requester" is the Product Owner (AD-4).
   Question 21: "this shop" is the seller's `B2C` channel across all its storefronts, as built. The error codes marked
   `proposed` wait for the Product Owner. The register of decisions the audit reserves for the Product Owner (AD-1 to
   AD-14) is answered only where its own file says so.
3. Review and merge to `main` (not done).
4. A green `pnpm check` on `main` itself, if the run output shows a baseline fault.
5. The six out-of-scope rows below do not block; each re-enters acceptance only when its owner delivers.

## Rows that are not PASS

These rows stay BLOCKED until the proof exists. Every row below except SEC-02 is **out of D24 scope: owned by the issue in its
Gate cell; does not block D24 acceptance (Product Owner decision, 3 December 2026)**. For RD-03 and RD-04 the decision names
only a part (the Content part, the Guest half); the in-scope remainder, named in [the acceptance section](acceptance.md#acceptance-of-d24),
is not proven. The contract D24 prepared states what the owner must deliver; it is not a pass.

| Row    | Status  | Gate                                                                                                                                                                                                                                                                                                                                                   | Missing proof                                                                                                                                                                                                                                                     | Contract D24 prepared                                                                                                  |
| ------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| ID-06  | BLOCKED | Out of D24 scope: owned by #895, #1419; does not block D24 acceptance (Product Owner decision, 3 December 2026). Gate: #895, #1419                                                                                                                                                                                                                     | Owner-backed Guest reader; foreign and stale Guest evidence refused by an owner (display price kept, AD-1)                                                                                                                                                        | none                                                                                                                   |
| RD-03  | BLOCKED | Out of D24 scope: owned by #1460/#1462 (Content part only); does not block D24 acceptance (Product Owner decision, 3 December 2026). Gate: RD-07, AD-12                                                                                                                                                                                                | Owner outage injected for Product facts; Content degradation                                                                                                                                                                                                      | none                                                                                                                   |
| RD-04  | BLOCKED | Out of D24 scope: owned by #895, #1419 (Guest half only); does not block D24 acceptance (Product Owner decision, 3 December 2026). Gate: AD-8, #895, #1419                                                                                                                                                                                             | The 4 of 7 Pricing outcomes not composed; the composed `PRICED` answer rests on Catalog's validity lease, which the Catalog owner has not reviewed                                                                                                                | none                                                                                                                   |
| RD-05  | BLOCKED | Out of D24 scope: owned by #874; does not block D24 acceptance (Product Owner decision, 3 December 2026). Gate: #874, Catalog, Assortment                                                                                                                                                                                                              | Real availability answer through the storefront                                                                                                                                                                                                                   | `@app/availability-contracts` consumer contract; owner ports `AvailabilityCatalogOwner`, `AvailabilityAssortmentOwner` |
| RD-07  | BLOCKED | Out of D24 scope: owned by #1460, #1462; does not block D24 acceptance (Product Owner decision, 3 December 2026). Gate: D23_CONTENT (#1448, `feat/d23-content`, #1460, #1462)                                                                                                                                                                          | Published Content read                                                                                                                                                                                                                                            | `product-content.ts` (draft)                                                                                           |
| ACT-06 | BLOCKED | Out of D24 scope: owned by #326, #1405; does not block D24 acceptance (Product Owner decision, 3 December 2026). Create, new delivery, revoke and acceptance are published and composed since 8 December 2026 ([acceptance](acceptance.md#invitation-acceptance-8-december-2026)). Gate: D22 (#1598, merged as `24eeb00751`), D21 (#1405, #326), AD-12 | A proven transport result: the owner now reads its recorded delivery state (`PROVIDER_ACCEPTED` at most, never a delivery) and the storefront shows it, but no real provider result is recorded and the Communications worker does not run in the composed suites | `counterparty-invitation.ts` (draft)                                                                                   |

## Contract drafts for D22 and D23 (not published)

_Superseded on 7 December 2026 by the REST rework (ADR-0037): the five Content reads and the invitation revoke are
published operations of the definition, and the drafts below were replaced by their schemas. Invitation create,
deliveries and acceptance were published on 8 December 2026, so every designed operation is published (47 designed; 48 published since the invitation read with its delivery state was added on 9 December 2026). See the
[REST rework](acceptance.md#rest-rework-7-december-2026).
The section is kept as it was written._

Typed schemas that state what the edge will publish once the owners deliver; none is in the route inventory, manifest,
route limits or examples, and neither changes a row's status. Neither is in the package's `exports`, so nothing can
import them as a stable contract; only the unit test below reads the files.

- D22 (#326 lifecycle, #1405 delivery; row ACT-06):
  [counterparty-invitation.ts](../../../packages/commerce-storefront-api-contracts/src/counterparty-invitation.ts), four
  change operations (create, resend, revoke, claim). The secret travels only in the claim's `claimProof`; the inviter and
  claimant come from the token; `delivery.state` is absent until a transport answers, and an unconfirmed delivery keeps the
  `INVITATION_DELIVERY_UNCONFIRMED` notice.
- D23 (#1460 read, #1462 handoff; row RD-07):
  [product-content.ts](../../../packages/commerce-storefront-api-contracts/src/product-content.ts), the published content
  of one Product in one language; a media reference states `PUBLIC` or `ENTITLED` and is never a download right. Field
  names are provisional until #1460 is on `main`.
- Pinned by `tests/unit/owner-contract-drafts.test.ts`. To publish: add the route to the channel inventory and manifest,
  its route-limit key, ingress and owner calls, then the composed proof.
