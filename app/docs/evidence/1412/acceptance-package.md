# D24 acceptance package — #1412 / #1427 (2 December 2026)

**State: of the 30 matrix rows, 19 are PASS, none is FAIL and 11 are BLOCKED (ID-06, RD-03, RD-04, RD-05,
RD-07, RD-10, ACT-02, ACT-06, SEC-02 to SEC-04); D24 is not accepted.** Statuses are the #1427 model's: PASS, FAIL, BLOCKED,
not run. Preparing a contract for an owner does not change a row's status. 1 of 15 sub-issues is fully met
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
  `apps/shell-super-app/tests/integration/`, plus the token endpoint and external identity suites. The consent suite
  and the staff-visibility suite are not among them: both moved out with their code (AD-6, AD-7).
- One agent security review of the whole diff (not a person's): no cross-customer, cross-Tenant or cross-profile
  leak; its findings are recorded as open risks in the [handoff](handoff.md#residual-security-risks).

## Before #1412 can be accepted

1. Approvals and reviews, as they stand (none is posted on GitHub):
   - [ADR-0033](../../../../docs/adr/0033-commerce-storefront-api-edge.md): approved by the user as Product Owner on
     2 December 2026 (chat instruction in the implementing session).
   - [ADR-0034](../../../../docs/adr/0034-delegation-for-signed-in-shop-customers.md): proposed, reduced to the Pricing
     relay. A Product Owner security review of that relay is **required before release** and has not happened; an
     agent reviewed the text against its code and the whole diff, and no person has reviewed it.
   - [ADR-0035](../../../../docs/adr/0035-display-price-before-a-cart.md): proposed. The display price is the
     requester's decision of 2 December 2026; no Product Owner approval is on record, and no person has reviewed it.
   - Catalog's 5 to 10 minute validity lease (ADR-0035) needs a review by the Catalog owner.
2. Product-owner answers: each of the handoff questions names who answered it. Apart from the issuer approval
   (ADR-0033), every answer is the requester's, and no record shows that "the requester" is the Product Owner (AD-4).
   Question 21: "this shop" is the seller's `B2C` channel across all its storefronts, as built. The error codes marked
   `proposed` wait for the Product Owner. The register of decisions the audit reserves for the Product Owner (AD-1 to
   AD-14) is answered only where its own file says so.
3. Review and merge to `main` (not done).
4. A green `pnpm check` on `main` itself, if the run output shows a baseline fault.
5. Every BLOCKED row below reaches PASS, each on a test with committed run output.

## Rows that are not PASS

These rows stay BLOCKED or FAIL until the proof exists or the Product Owner decides by name, date and source (AD-4).
The contract D24 prepared states what the owner must deliver; it is not a pass.

| Row    | Status  | Gate                                                         | Missing proof                                                                                                                                      | Contract D24 prepared                                                                                                  |
| ------ | ------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| ID-06  | BLOCKED | #895, #1419                                                  | Owner-backed Guest reader; foreign and stale Guest evidence refused by an owner (display price kept, AD-1)                                         | none                                                                                                                   |
| RD-03  | BLOCKED | RD-07, AD-12                                                 | Owner outage injected for Product facts; Content degradation                                                                                       | none                                                                                                                   |
| RD-04  | BLOCKED | AD-8, #895, #1419                                            | The 4 of 7 Pricing outcomes not composed; the composed `PRICED` answer rests on Catalog's validity lease, which the Catalog owner has not reviewed | none                                                                                                                   |
| RD-05  | BLOCKED | #874, Catalog, Assortment                                    | Real availability answer through the storefront                                                                                                    | `@app/availability-contracts` consumer contract; owner ports `AvailabilityCatalogOwner`, `AvailabilityAssortmentOwner` |
| RD-07  | BLOCKED | D23_CONTENT (#1448, `feat/d23-content`, #1460, #1462)        | Published Content read                                                                                                                             | `product-content.ts` (draft)                                                                                           |
| RD-10  | BLOCKED | AD-13, operator of the first deployment                      | Measured load and approved limits                                                                                                                  | `deployment-and-core-contracts.md`                                                                                     |
| ACT-06 | BLOCKED | D22 (#1405, `feat/d22-messaging-adapter`), D21 (#326), AD-12 | Invitation delivery                                                                                                                                | `counterparty-invitation.ts` (draft)                                                                                   |
| SEC-02 | BLOCKED | AD-12, AD-13 (platform owner)                                | Trace and metric surface; invitation secret case (invitations are deferred). Guest cookie and the owner defect are composed (d24r-08b)             | `commerce-storefront-owner-refusal.test.ts`                                                                            |
| SEC-03 | BLOCKED | Operator of the first deployment                             | A deployment and its snapshot; route records are composed on 34 of 35 routes (not the price route) (d24r-08b)                                      | `deployment-and-core-contracts.md`                                                                                     |
| SEC-04 | BLOCKED | H6, H8, H9                                                   | Deployment snapshot (operator), handoff linked from #1427 (a GitHub write the agent does not make), completion gate                                | none                                                                                                                   |

## Contract drafts for D22 and D23 (not published)

Typed schemas that state what the edge will publish once the owners deliver; none is in the route inventory, manifest,
route limits or examples, and neither changes a row's status. Neither is in the package's `exports`, so nothing can
import them as a stable contract; only the unit test below reads the files.

- D22 (#326 lifecycle, #1405 delivery; rows ACT-06, SEC-02):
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
