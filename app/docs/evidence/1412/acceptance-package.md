# D24 acceptance package — #1412 / #1427 (2 December 2026)

**State: 20 of 30 matrix rows pass, 8 are partial, 2 are blocked, none fails.** 1 of 15 sub-issues is fully met
(#1415, a decision); 14 are partial. Nothing is on `main`; the branch `feat/d24-commerce-storefront-api` is local, not
pushed, with no pull request. Evidence: [acceptance](acceptance.md), [roll-ups](rollups.md), [handoff](handoff.md).

## What was run on this tree
- All 12 `commerce-storefront-*` composed suites, one at a time: pass (actions, identity and staff-visibility each
  failed once with an owner-bootstrap error or a port clash with another session and passed on the immediate rerun).
- Unit tests of 13 packages (edge, contracts, Catalog, Pricing, Customer Context, Privacy, Availability, Inventory,
  Assortment, Shell, Core): pass.
- Full `pnpm check`: **not green here, and not because of this branch.** Catalog, Privacy and Inventory fail to build
  their client (`[lang]/page.tsx`, TS2353/TS2820) on plain `main` (`e204e62807`) as well; the module manifests of
  built verticals are then stale.
- One independent security review of the whole diff: no cross-customer, cross-Tenant or cross-profile leak; nine
  findings recorded as open risks in the handoff.

## Rows still open
| Row | State | Owner | Exact unblock |
|---|---|---|---|
| ID-09 | partial | D24 follow-up | Exercise the price of one of several Markets (409 until chosen, then that Market's price) |
| RD-05 | partial | none (no open issue) | Catalog selection meaning and Assortment `PURCHASE` eligibility; #874 publication |
| RD-07 | blocked | D23_CONTENT (#1448, `feat/d23-content`) | Published Content read on `main` |
| RD-08 | partial | requester | Answer handoff question 24 (idle-expired session code; needs portal realm retention, #509) |
| RD-09 | partial | D24 follow-up | Show one Guest's display context kept apart from another's |
| RD-10, SEC-03 | partial | deployment | Deployment snapshot, load measurement, rate-limit values |
| ACT-06 | blocked | D22 (#1405, `feat/d22-messaging-adapter`) | Delivery of invitations |
| SEC-01 | partial | Core + deployment | Core change for storefront scope in the lookup; deployment |
| SEC-02 | partial | D21/D22 (#326) | Invitations |

## Before #1412 can be accepted
1. A human security review of ADR-0034 and ADR-0035 and the open risks in the handoff.
2. Product-owner approvals: handoff questions still open (business-customer visibility, public `REJECTED` answer,
   stock probing by quantity, reserved-stock rule, question 24).
3. Review, push and merge to `main` (not done; not asked for).
4. A green `pnpm check` on `main` itself (baseline fault above).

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
