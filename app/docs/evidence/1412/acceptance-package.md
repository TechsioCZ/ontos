# D24 acceptance package — #1412 / #1427 (2 December 2026)

**State: 23 of 30 matrix rows pass and 7 are accepted on a contract only (outside D24); none is partial, blocked or fails.** 1 of 15 sub-issues is fully met
(#1415, a decision); 14 are partial. Nothing is on `main`; the branch `feat/d24-commerce-storefront-api` is local, not
pushed, with no pull request. Evidence: [acceptance](acceptance.md), [roll-ups](rollups.md), [handoff](handoff.md).

## What was run on this tree
- Composed suites are sensitive to machine load: under a load average of 16 the price suite twice answered `INDETERMINATE`
  (an owner read timed out into the retry budget) and passed unchanged on the next run. Run them one at a time.
- All 12 `commerce-storefront-*` composed suites, one at a time: pass (actions, identity and staff-visibility each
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
2. Product-owner answers: handoff questions 1 to 20 and 22 to 24 are answered (2 December 2026, as recommended).
   Open: question 21 (is "this shop" the seller's `B2C` channel across all storefronts, or one storefront application?).
3. Review, push and merge to `main` (not done; not asked for).
4. A green `pnpm check` on `main` itself (baseline fault above).

## Rows accepted on a contract only (outside D24)
| Row | Owner | Contract D24 prepared |
|---|---|---|
| RD-05 | #874, Catalog, Assortment | `@app/availability-contracts` consumer contract; owner ports `AvailabilityCatalogOwner`, `AvailabilityAssortmentOwner` |
| RD-07 | D23_CONTENT (#1448, `feat/d23-content`) | `product-content.ts` (draft) |
| RD-10, SEC-03 | Operator of the first deployment | `deployment-and-core-contracts.md` |
| SEC-01 | Core | `deployment-and-core-contracts.md` |
| ACT-06, SEC-02 | D22 (#1405, `feat/d22-messaging-adapter`), D21 (#326) | `counterparty-invitation.ts` (draft) |

## Contract drafts for D22 and D23 (not published)
Typed schemas that state what the edge will publish once the owners deliver; none is in the route inventory, manifest,
route limits or examples, and neither changes a row's status.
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
