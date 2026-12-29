# D24 acceptance package — #1412 / #1427

## Release assessment

**26 December 2026 · #2358.** The [30-row matrix](acceptance.md#matrix) covers `99656a3056`. The
[executing jobs](run-output/2026-12-26-suite-map.md) ran on the identical tree before the successful
merge queue result. The subsequent documentation and comment changes through `7e5f43420b` leave the
tested behaviour unchanged.

**26 December 2026 · recheck at `bb4ed29119`.** The [assessment](acceptance.md#acceptance-of-d24)
now includes local evidence alongside the original CI results. Only RD-03 changed grade.

| Decision             | Result                                                        | What would change it                                                                                                                                                                                                                                                                                                                               |
| -------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D24 acceptance       | **BLOCKED** · 20 PASS within the cited tests, 10 BLOCKED      | Complete the missing cases below. Record the [original owners' decisions](acceptance.md#owner-gates) and [exception decisions](acceptance.md#release-decisions) for this release.                                                                                                                                                                  |
| Production readiness | **BLOCKED** · target measurements and correlation NOT_RUN     | Operations and Platform must identify the deployed Composition, verify [tenant prerequisites](handoff.md#deployment-prerequisites), attach [load and request records](deployment-and-core-contracts.md) and obtain Security, Privacy and PO approvals.                                                                                             |
| Guest purchase       | **BLOCKED** · no published Cart, Checkout or order submission | [#1997](https://github.com/TechsioCZ/ontos/issues/1997), [#2171](https://github.com/TechsioCZ/ontos/issues/2171) and [#341](https://github.com/TechsioCZ/ontos/issues/341) must trace anonymous recovery and submission to one Accepted Order attributed to the correct Party and Retail Profile. D24 acceptance alone cannot establish that path. |

## Evidence still required

- **ID-06, RD-04, RD-05, RD-07.** Demonstrate protected Guest authority, [Pricing decisions from the owner](acceptance.md#pricing-outcomes)
  and [binding availability](acceptance.md#stock-and-content). Confirm the registration binding and verify media on the target.
- **ACT-03 and ACT-06.** Decide whether Launch needs Retail payment terms. Prove real eligibility if required.
  Join [the four invitation results](acceptance.md#invitation-evidence) through the authorised relay
  and live provider. Receipt in a real inbox remains unknown.
- **RD-10, SEC-02, SEC-03, SEC-04.** Verify all 59 operation budgets and requests, safe diagnostics,
  authorisation, retention and measured thresholds. Complete [H1–H9](acceptance.md#required-outputs-1427-h1h9)
  including [the 13 proposed texts](handoff.md#proposed-error-texts) and handoff from #1427.

Carry-over of the 3, 8 and 9 December decisions is **not confirmed**. ACT-02 has a technical PASS for
the actual Privacy change with fixture grants. No tests-only invitation waiver or operational waiver has
been applied. See [issue roll-ups](rollups.md) and [downstream use](handoff.md).

## Draft for #1427

For the owner to post after integration. Pin the evidence links to the integrated revision and update
any affected cases first. No GitHub post is part of this package.

> The [D24 assessment](https://github.com/TechsioCZ/ontos/blob/main/app/docs/evidence/1412/acceptance.md#matrix)
> records 20 scoped passes and 10 blocked scenarios after the local RD-03 recheck.
> The CI baseline is `99656a3056`. The
> [suite map](https://github.com/TechsioCZ/ontos/blob/main/app/docs/evidence/1412/run-output/2026-12-26-suite-map.md)
> identifies the jobs behind [queue run 51858629857](https://github.com/TechsioCZ/ontos/actions/runs/51858629857).
> D24 acceptance and production readiness remain blocked. The
> [handoff](https://github.com/TechsioCZ/ontos/blob/main/app/docs/evidence/1412/handoff.md) and
> [deployment record](https://github.com/TechsioCZ/ontos/blob/main/app/docs/evidence/1412/deployment-and-core-contracts.md)
> identify the missing owner decisions, delivery evidence and target checks. Please record which December
> decisions apply to the release. Guest purchase remains blocked separately on #1997, #2171 and #341.

## Historical package of 2–9 December 2026

The branch status, decisions and test claims below apply only to that package. Its
[9 December local run](run-output/2026-12-09-final.md) used `279a8c88e7`.

<details>
<summary>Original package and amendments</summary>

**State: of the 30 matrix rows, 25 are PASS, none is FAIL and 5 are BLOCKED and out of D24's scope (ID-06, RD-03, RD-04,
RD-05, RD-07); every other row is PASS. ACT-06 was re-graded to PASS on 9 December 2026 on tests only (the Product Owner's decision of 9 December 2026 (the user, in chat, as Product Owner and invitation owner); see its row): the transport is not proven and the #1427 rule "BLOCKED without a proven transport" is overridden by that decision, which the Product Owner confirmed again on 9 December 2026; the grade stands. ACT-02 was re-graded to PASS on 8 December 2026: the Product Owner's
order of that day brought it back into D24's scope, and it is implemented and composed. D24 acceptance requires every row in D24's scope to be PASS
([Acceptance of D24](acceptance.md#historical-acceptance-of-d24)).** Statuses are the #1427 model's: PASS, FAIL, BLOCKED, not run.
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

These rows stay BLOCKED until the proof exists, except ACT-06 (PASS on tests only since 9 December 2026, transport not proven, the #1427 rule overridden by the Product Owner and confirmed again on 9 December 2026; listed for its caveat). Every row below except SEC-02 and ACT-06 is **out of D24 scope: owned by the issue in its
Gate cell; does not block D24 acceptance (Product Owner decision, 3 December 2026)**. For RD-03 and RD-04 the decision names
only a part (the Content part, the Guest half); the in-scope remainder, named in [the acceptance section](acceptance.md#historical-acceptance-of-d24),
is not proven. The contract D24 prepared states what the owner must deliver; it is not a pass.

| Row    | Status  | Gate                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Missing proof                                                                                                                                                                                                                                                     | Contract D24 prepared                                                                                                  |
| ------ | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| ID-06  | BLOCKED | Out of D24 scope: owned by #895, #1419; does not block D24 acceptance (Product Owner decision, 3 December 2026). Gate: #895, #1419                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Owner-backed Guest reader; foreign and stale Guest evidence refused by an owner (display price kept, AD-1)                                                                                                                                                        | none                                                                                                                   |
| RD-03  | BLOCKED | Out of D24 scope: owned by #1460/#1462 (Content part only); does not block D24 acceptance (Product Owner decision, 3 December 2026). Gate: RD-07, AD-12                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Owner outage injected for Product facts; Content degradation                                                                                                                                                                                                      | none                                                                                                                   |
| RD-04  | BLOCKED | Out of D24 scope: owned by #895, #1419 (Guest half only); does not block D24 acceptance (Product Owner decision, 3 December 2026). Gate: AD-8, #895, #1419                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | The 4 of 7 Pricing outcomes not composed; the composed `PRICED` answer rests on Catalog's validity lease, which the Catalog owner has not reviewed                                                                                                                | none                                                                                                                   |
| RD-05  | BLOCKED | Out of D24 scope: owned by #874; does not block D24 acceptance (Product Owner decision, 3 December 2026). Gate: #874, Catalog, Assortment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Real availability answer through the storefront                                                                                                                                                                                                                   | `@app/availability-contracts` consumer contract; owner ports `AvailabilityCatalogOwner`, `AvailabilityAssortmentOwner` |
| RD-07  | BLOCKED | Out of D24 scope: owned by #1460, #1462; does not block D24 acceptance (Product Owner decision, 3 December 2026). Gate: D23_CONTENT (#1448, `feat/d23-content`, #1460, #1462)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Published Content read                                                                                                                                                                                                                                            | `product-content.ts` (draft)                                                                                           |
| ACT-06 | PASS    | PASS on tests alone by the Product Owner's decision of 9 December 2026 (the user, in chat, as Product Owner and invitation owner): no real delivery in development, no storefront claim page, atomic claim accepted as partial grant recovery, invitation email copy v1 approved; confirmed again by the Product Owner on 9 December 2026 (the #1427 rule "BLOCKED without a proven transport" is overridden, the grade stands). Composed: create, new delivery, resend, revoke, claim and a repeated claim, recorded delivery state (`PROVIDER_ACCEPTED` at most), a mismatched address refused, a failed claim leaving nothing granted. Not proven, left to a pre-production deployment check: no message sent, no Communications worker, provider or inbox ([not proven](run-output/2026-12-09-invitation-chain.md#not-proven-transport)). Earlier gate text: Out of D24 scope: owned by #326, #1405; does not block D24 acceptance (Product Owner decision, 3 December 2026). Create, new delivery, revoke and acceptance are published and composed since 8 December 2026 ([acceptance](acceptance.md#invitation-acceptance-8-december-2026)). Gate: D22 (#1598, merged as `24eeb00751`), D21 (#1405, #326), AD-12 | A proven transport result: the owner now reads its recorded delivery state (`PROVIDER_ACCEPTED` at most, never a delivery) and the storefront shows it, but no real provider result is recorded and the Communications worker does not run in the composed suites | `counterparty-invitation.ts` (draft)                                                                                   |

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

</details>
