# D24 roll-ups and per-issue verdicts

## Assessment of 26 December 2026

The [matrix](acceptance.md#matrix) and [job map](run-output/2026-12-26-suite-map.md) cover `99656a3056`.
Eight identity, five read, five action and one diagnostics scenario pass at their stated boundaries.
Eleven scenarios are BLOCKED. The roll-up records evidence and changes no issue state.

**26 December 2026 · recheck at `bb4ed29119`.** [RD-03](acceptance.md#product-components) adds one local
pass. Eight identity, six read, five action and one diagnostics scenario now pass. Ten remain BLOCKED.

- **D24 acceptance · BLOCKED.** Pricing, availability and Content gates remain open. The
  [original owners](acceptance.md#owner-gates) must also record their own acceptance. Carry-over of the
  [December decisions](acceptance.md#release-decisions) is **not confirmed**.
- **Production readiness · BLOCKED.** The [deployment record](deployment-and-core-contracts.md) lacks
  approved sizing, target build and configuration, 59 route correlations and operational privacy evidence.
- **Guest purchase · BLOCKED.** [The handoff](handoff.md#blocked-scope) records the absent Cart and Checkout
  operations and missing attribution through an Accepted Order under #1997, #2171 and #341.

## Verdict per sub-issue

| Issue           | What this evidence establishes                                                                                                                                                                            | Remaining gate                                                                           |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| #1413 and #1414 | Native v1 inventory, examples and route-specific contracts.                                                                                                                                               | PO review of the inventory, wording and required scenarios.                              |
| #1415           | [ADR-0034](../../../../docs/adr/0034-commerce-storefront-api-edge.md#decision) supersedes the ADR-0017 permission for a Medusa facade. ACT-07 verifies refusal of compatibility and generic Action paths. | Decision recorded.                                                                       |
| #1416 and #1417 | Shell issues the client token and binds the registered application, seller and Channel.                                                                                                                   | Verify deployed enrollment, rotation, revocation and scopes.                             |
| #1418 and #1419 | Commerce Portal identity and customer context stay separate from the client. A Guest reference supports display.                                                                                          | ID-06 requires owner-backed protected use.                                               |
| #1420           | Retail and Counterparty revocations are exercised under a live session.                                                                                                                                   | #325–#328 and #332 require the original owners' evidence.                                |
| #1421 and #1422 | Public and customer reads, scoped Content, Variant price, stock and media checks have distinct coverage.                                                                                                  | [RD-04, RD-05 and RD-07](acceptance.md#reads-errors-cache-and-load) remain open.         |
| #1423           | Saved addresses, Counterparty access, Privacy and [recovery](acceptance.md#repeating-a-change) have bounded CI proof.                                                                                     | Resolve Retail entitlement and [invitation delivery](acceptance.md#invitation-evidence). |
| #1424 and #1425 | Problem Details, client limits and cache rules tested in fixtures.                                                                                                                                        | PO approval of [13 Czech texts](handoff.md#proposed-error-texts) and RD-10 sizing.       |
| #1426           | CI correlates selected owner outcomes and tests redaction.                                                                                                                                                | SEC-02 and SEC-03 require target export, access, retention and deployment evidence.      |
| #1427           | [Acceptance package](acceptance-package.md), 30 assessed scenarios and a [draft handoff](acceptance-package.md#draft-for-1427).                                                                           | Close missing evidence, record decisions and link the reviewed package from #1427.       |

## Historical roll-ups

The earlier issue counts and branch state below belong to the December branch review. The later
#2355 and #2356 corrections are retained with that record.

<details>
<summary>Earlier per-issue verdicts and parent roll-ups</summary>

Row statuses and counts are those of the [acceptance evidence](acceptance.md), which owns them; this file only
rolls them up per issue. **No D24 issue is ready to be closed as accepted except the #1415 decision.** A verdict
here closes nothing. Pull request #1826 is open and not merged.

## Earlier verdict per sub-issue

| Issue | Verdict         | Delivered                                                                                                                                                                                                                                                                                                                                                                           | Missing                                                                                                                                                                                     |
| ----- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #1413 | Partial         | Native edge, versioned contracts with contract-checked examples, separate identities, exact owner operations for the published routes, and the availability state and tests of every route in the inventory.                                                                                                                                                                        | Invitation family (#326), Consent routes (#332), B2B and signed-in Product browsing and price; owner gates.                                                                                 |
| #1414 | Partial         | Edge unit, channel generator, inventory and examples of the published routes, no generic Action path, composed refusals of every published route.                                                                                                                                                                                                                                   | Product-owner approval of the inventory and wording; the routes whose owner gates are open stay mounted (module activation is the publication gate, AD-11).                                 |
| #1415 | Done (decision) | No Medusa route, DTO, SDK or facade; [ADR-0034](../../../../docs/adr/0034-commerce-storefront-api-edge.md#decision) excludes it, a composed test sends Medusa-shaped routes and a body (ACT-07). ADR-0017 and its index entry, the application boundaries guide and the Commerce glossary state since 25 December 2026 (#2356) that ADR-0034 supersedes the permission to build it. | Nothing.                                                                                                                                                                                    |
| #1416 | Partial         | Application identity, Retail and B2B customer, Market context and owner Permissions are separate.                                                                                                                                                                                                                                                                                   | Everything open in #1417–#1420.                                                                                                                                                             |
| #1417 | Partial         | OAuth2 client credentials with the issuer approved by the user as Product Owner (ADR-0034, 2 December 2026), the client binding as a Storefront Registry record, next-request revocation, rotation, an operator command that enrols a client through Registry.                                                                                                                      | No deployed configuration (accepted without one, decision of 3 December 2026); the operator command was not run against a deployment.                                                       |
| #1418 | Partial         | Portal session possession and handoff for Retail and B2B; no Guest downgrade; public Product reads answer a presented session as they answer none.                                                                                                                                                                                                                                  | Guest evidence for purchasing (#895, #1419).                                                                                                                                                |
| #1419 | Partial         | Current application and Channel, Market context, trusted seller, the customer’s own Retail and Counterparty subjects; a display-only purchasing context for the display price (ADR-0036), which is not an owner-verified Guest.                                                                                                                                                     | The owner-backed Profile, Guest and Party reader for Pricing (#895, #1419); the production blocker `pricingPurchaseContextOwnerAuthorityUnavailableLive` is still installed.                |
| #1420 | Partial         | Retail Binding and Permission and Counterparty Commerce Permission, enforced per request with revocation; public Product reads admitted by each owner.                                                                                                                                                                                                                              | Guest purchasing authority (#895); owner acceptance (#325, #328, #332); own Consent (#332).                                                                                                 |
| #1421 | Partial         | Context, subjects, Retail and Counterparty profile, address and payment term reads and changes, the anonymous and signed-in Retail display price; Problem Details.                                                                                                                                                                                                                  | See #1422 and #1423; no Consent, B2B price or invitation operation can be used.                                                                                                             |
| #1422 | Partial         | Allowlisted context, subject, Retail and Counterparty reads, payment terms; anonymous Product list (a complete page or a declared error) and detail under Assortment visibility; availability and display price on detail and a signed-in Retail price route.                                                                                                                       | Content component (#1460, #1462); Availability answers `INDETERMINATE` only (#874); list total or safe count (decided: none); staff visibility administration (moved out of D24, AD-7).     |
| #1423 | Partial         | Saved address and Counterparty access changes, own Consent, invitations and the preference routes; one effect per key; an unconfirmed change is repeated under its key (ADR-0037, ACT-04, ACT-05). The three change-resolution routes were removed on 7 December 2026.                                                                                                              | Whether Retail needs a payment term at Launch (Product Owner, #332; ACT-03). A real delivery (ACT-06). No published change returns a proposal (ACT-05).                                     |
| #1424 | Partial         | Typed errors, redacting request record, request rate and in-flight limits, this evidence.                                                                                                                                                                                                                                                                                           | #1425, #1426, #1427 each open; owner gates.                                                                                                                                                 |
| #1425 | Partial         | Versioned error and notice catalogue, owner mapping, no cache, deadline, size, attempt, in-flight and request-rate limits, composed boundary proof.                                                                                                                                                                                                                                 | Approval of the proposed codes by the Product Owner.                                                                                                                                        |
| #1426 | Partial         | Correlation and trace context to owners, request record with partial outcomes that names the owner that failed, owner records of Reads and of refused and failed changes, and of a principal authentication refusal, redaction of unexpected failures, diagnostic access and retention inventory.                                                                                   | Retention periods under Privacy #509; a rate view, metrics export or diagnostic access Permission (platform owner).                                                                         |
| #1427 | Partial         | Composed context, Retail, B2B, payment term, Action, refusal, diagnostics and bounds proofs; evidence, examples and handoff.                                                                                                                                                                                                                                                        | Content and invitation rows; owner gates. Deployment snapshot and completion gate waived by the Product Owner decision of 3 December 2026; the handoff link from #1427 is left to the user. |

## #1412 root (integrated acceptance AC-01–15)

Not accepted yet: D24 acceptance requires every row in D24's scope to be PASS, and rows owned by other issues do not block it (Product Owner decision, 3 December 2026; [Acceptance of D24](acceptance.md#historical-acceptance-of-d24)). Met only for the published subset: native allowlisted routes without Medusa or a generic proxy
(AC-01), a real inbound OAuth2 issuer and validator (part of AC-02), an owner-resolved Retail Market context (part
of AC-05), anonymous Product reads, configured limits and redacted diagnostics (part of AC-10, AC-11). Not met: the
Guest purchasing reads and Pricing on an owner-verified Guest (AC-03, AC-06, AC-07; the display price is
display-only), B2B beyond the published Counterparty routes (part of AC-04), Consent, preference and invitation
Actions (AC-08, AC-09), measured limits (AC-10: measured on a laptop as relative cost only; accepted without a deployment by the decision of 3 December 2026), owner closures (AC-12), deployed E2E report (AC-13), approved
handoff wording (AC-14), branch acceptance (AC-15). Published scope changes no downstream `PARK` or `LATER` gate.

## Sub-issue count

Of the 15 sub-issues #1413 to #1427, one is done: the #1415 decision. The other 14 are partial.

## Parent roll-ups

- **#1413 / #1415 — contracts and compatibility.** The contract is native and versioned (inventory, error
  catalogue and examples). The approved 1C scope is partly unpublished. No compatibility work exists or is
  planned.
- **#1416 — connection, customer, context.** The Retail and B2B signed-in paths are proven locally end to end.
  Anonymous public Product reads and the anonymous display price are proven; owner-verified Guest purchasing is
  not. Rows ID-01–09: eight PASS (ID-06 BLOCKED, out of D24 scope: #895, #1419).
- **#1421 — reads and changes.** Anonymous Product list and detail with availability and display price, Retail
  and Counterparty profile, address book and payment term reads, Counterparty access changes. Since 8 December 2026 a
  Counterparty invitation can be created, sent again, revoked and accepted. Since 9 December 2026 the storefront also states the delivery the owner
  recorded for the newest message, never more than a provider acceptance; no delivery is proven, and no message is
  sent before #1405 runs. The customer's own marketing Consent was implemented on 8 December 2026 by the Product Owner's order
  ([acceptance](acceptance.md#own-marketing-consent-8-december-2026)) and is back in D24's scope by that order; ACT-02
  was re-graded to PASS on 8 December 2026. Rows RD-01–07: three PASS (RD-01, RD-02, RD-06; RD-03, RD-04, RD-05 and RD-07 BLOCKED, out of D24 scope in whole or in
  part: #874, #895/#1419, #1460/#1462); ACT-01–07: all seven PASS (ACT-06 PASS on tests only since 9 December 2026: transport not proven, the #1427 rule
  "BLOCKED without a proven transport" overridden by the Product Owner's decision of 9 December 2026, which the Product Owner
  confirmed again that day; no real delivery result is proven, see its row).
- **#1424 — errors, data protection, takeover.** The mechanisms exist and are proven in part; of RD-08–10 and
  SEC-01–04 RD-08 to RD-10, SEC-01, SEC-03 and SEC-04 pass (RD-10, SEC-03 and SEC-04 accepted without a deployment, Product Owner
  decision of 3 December 2026); SEC-02 is PASS (span and metric surface scanned). Takeover by a next team is
  possible only for the published routes and only as development input.

</details>
