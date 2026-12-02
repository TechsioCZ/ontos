# D24 acceptance package — #1412 / #1427 (2 December 2026)

**State: of the 30 matrix rows, 17 are PASS, 1 is FAIL (RD-02) and 12 are BLOCKED (ID-06, RD-03, RD-04, RD-05,
RD-07, RD-10, ACT-02, ACT-06, SEC-01 to SEC-04); D24 is not accepted.** Statuses are the #1427 model's: PASS, FAIL, BLOCKED,
not run. Preparing a contract for an owner does not change a row's status. 1 of 15 sub-issues is fully met
(#1415, a decision); 14 are partial. Nothing is on `main`; the branch `feat/d24-commerce-storefront-api` is local, not
pushed, with no pull request. Evidence: [acceptance](acceptance.md), [roll-ups](rollups.md), [handoff](handoff.md).

## What was run on this tree

- Composed suites are sensitive to machine load: under a load average of 16 the price suite twice answered `INDETERMINATE`
  (an owner read timed out into the retry budget) and passed unchanged on the next run. Run them one at a time.
- The 11 remaining `commerce-storefront-*` composed suites (the staff-visibility suite moved out with AD-7), one at a time: pass (actions and identity each
  failed once with an owner-bootstrap error or a port clash with another session and passed on the immediate rerun).
- Unit tests of 13 packages (edge, contracts, Catalog, Pricing, Customer Context, Privacy, Availability, Inventory,
  Assortment, Shell, Core): pass.
- Full `pnpm check`: **not green here, and not because of this branch.** Catalog, Privacy and Inventory fail to build
  their client (`[lang]/page.tsx`, TS2353/TS2820) on plain `main` (`e204e62807`) as well; the module manifests of
  built verticals are then stale.
- One independent security review of the whole diff: no cross-customer, cross-Tenant or cross-profile leak; nine
  findings recorded as open risks in the handoff.

## Before #1412 can be accepted

1. ~~A security review of ADR-0034 and ADR-0035~~ done 2 December 2026 by the requester's instruction (agent review of the ADR text against its code and of the whole diff; both ADRs updated, the open risks stay in the handoff). No person has reviewed them.
2. Product-owner answers: all 24 handoff questions are answered (2 December 2026). Question 21: "this shop" is the
   seller's `B2C` channel across all its storefronts, as built. The register of decisions the audit reserves for the
   Product Owner (AD-1 to AD-14) is open, and no record shows that "the requester" is the Product Owner (AD-4).
3. Review, push and merge to `main` (not done; not asked for).
4. A green `pnpm check` on `main` itself (baseline fault above).
5. Every BLOCKED row below reaches PASS and RD-02 is resolved, each on a test with committed run output.

## Rows that are not PASS

These rows stay BLOCKED or FAIL until the proof exists or the Product Owner decides by name, date and source (AD-4).
The contract D24 prepared states what the owner must deliver; it is not a pass.

| Row    | Status  | Gate                                                         | Missing proof                                                                                                  | Contract D24 prepared                                                                                                  |
| ------ | ------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| ID-06  | BLOCKED | AD-1                                                         | Owner-backed Guest context; foreign and stale Guest evidence refused                                           | none                                                                                                                   |
| RD-02  | FAIL    | AD-5                                                         | A complete page or a declared error instead of a disclosed bound                                               | none                                                                                                                   |
| RD-03  | BLOCKED | RD-07, AD-12                                                 | Owner outage injected for Product facts; Content degradation                                                   | none                                                                                                                   |
| RD-04  | BLOCKED | AD-1, AD-8                                                   | The 4 of 7 Pricing outcomes not composed; no Catalog lease                                                     | none                                                                                                                   |
| RD-05  | BLOCKED | #874, Catalog, Assortment                                    | Real availability answer through the storefront                                                                | `@app/availability-contracts` consumer contract; owner ports `AvailabilityCatalogOwner`, `AvailabilityAssortmentOwner` |
| RD-07  | BLOCKED | D23_CONTENT (#1448, `feat/d23-content`, #1460, #1462)        | Published Content read                                                                                         | `product-content.ts` (draft)                                                                                           |
| RD-10  | BLOCKED | AD-13, operator of the first deployment                      | Measured load and approved limits                                                                              | `deployment-and-core-contracts.md`                                                                                     |
| ACT-06 | BLOCKED | D22 (#1405, `feat/d22-messaging-adapter`), D21 (#326), AD-12 | Invitation delivery                                                                                            | `counterparty-invitation.ts` (draft)                                                                                   |
| SEC-01 | BLOCKED | Core, d24r-08                                                | Owner capability on every route; Core record of a refused owner authentication                                 | `deployment-and-core-contracts.md`                                                                                     |
| SEC-02 | BLOCKED | AD-12, AD-1, AD-13, d24r-08                                  | Trace and metric surface; invitation, Guest cookie and real-defect cases; personal ids in the request log path | none                                                                                                                   |
| SEC-03 | BLOCKED | Operator of the first deployment                             | A deployment and its snapshot                                                                                  | `deployment-and-core-contracts.md`                                                                                     |
| SEC-04 | BLOCKED | H4, H6, H8, H9, d24r-12                                      | Committed run output, deployment snapshot, handoff linked from #1427, consistent evidence documents            | none                                                                                                                   |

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
