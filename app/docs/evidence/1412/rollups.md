# D24 roll-ups and per-issue verdicts

Same revision, statuses and limits as the [acceptance evidence](acceptance.md). **No D24 issue is
ready to be closed as accepted except the #1415 decision.** A verdict here closes nothing.

## Verdict per sub-issue

| Issue | Verdict         | Delivered                                                                                                                                                                                                             | Missing                                                                                                                                                  |
| ----- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #1413 | Partial         | Native edge, versioned contracts with contract-checked examples, separate identities, exact owner operations for published routes.                                                                                    | Price route (#895) and invitation family (#326); owner gates.                                                                                            |
| #1414 | Partial         | Edge unit, channel generator, inventory and examples of the published routes, no generic Action path, composed refusals of every published route.                                                                     | Price route (#895); product-owner approval of the inventory and wording.                                                                                 |
| #1415 | Done (decision) | No Medusa route, DTO, SDK or facade; ADR-0033 excludes it and ADR-0017 and Commerce guidance no longer permit one (`644ed9523f`).                                                                                     | — (No test sends a legacy-shaped request.)                                                                                                               |
| #1416 | Partial         | Application identity, Retail and B2B customer, Market context and owner Permissions are separate.                                                                                                                     | Everything open in #1417–#1420.                                                                                                                          |
| #1417 | Partial         | OAuth2 client credentials, trusted Storefront binding, next-request revocation, rotation, an operator command for workload bindings (not run here).                                                                   | No deployed or measured configuration.                                                                                                                   |
| #1418 | Partial         | Portal session possession and handoff for Retail and B2B; no Guest downgrade; public Product reads without any session.                                                                                               | Guest evidence for purchasing (#895).                                                                                                                    |
| #1419 | Partial         | Current application and Channel, Market context, trusted seller, the customer’s own Retail and Counterparty subjects; a display purchasing context for availability (`e6b49b8c2e`).                                   | Published price and Guest purchasing context proof (#895).                                                                                               |
| #1420 | Partial         | Retail Binding and Permission, Counterparty Commerce Permission and own Consent, enforced per request with revocation; public Product reads admitted by each owner.                                                   | Guest purchasing authority (#895); owner acceptance (#325, #328, #332).                                                                                  |
| #1421 | Partial         | Context, subjects, Retail and Counterparty profile, address, payment term and Consent reads and changes; Problem Details.                                                                                             | See #1422 and #1423.                                                                                                                                     |
| #1422 | Partial         | Allowlisted context, subject, Retail and Counterparty reads, payment terms, own Consent; anonymous Product list and detail under Assortment visibility; availability and display price on detail and for a signed-in customer.                                       | Content component; Availability answers `INDETERMINATE` only (#874); list total or safe count; staff visibility policy beyond the whole shop. |
| #1423 | Partial         | Saved address, Counterparty access and Consent withdrawal Actions, forwarded once; one effect per key, unconfirmed outcomes and the commit lookup (ACT-05) proven.                                                                                | Invitations (#326, D22) and delivery (ACT-06, D22). A parked proposal is unit-proven only: no published Action parks one.                                                                           |
| #1424 | Partial         | Typed errors, redacting request record, request rate and in-flight limits, this evidence.                                                                                                                             | #1425, #1426, #1427 each open; owner gates.                                                                                                              |
| #1425 | Partial         | Versioned error and notice catalogue, owner mapping, no cache, deadline, size, attempt, in-flight and request-rate limits, composed boundary proof.                                                                   | Measured values; approval of proposed codes.                                                                                                             |
| #1426 | Partial         | Correlation and trace context to owners, request record with partial outcomes, owner records of Reads and of refused and failed changes, redaction of unexpected failures, diagnostic access and retention inventory. | Retention periods under Privacy #509; a rate view or metrics export; owner record of a principal authentication refusal.                                 |
| #1427 | Partial         | Composed context, Retail, B2B, payment term, Consent, Action, refusal, diagnostics and bounds proofs; evidence, examples and handoff.                                                                                 | Content and invitation rows; load measurement; owner gates; deployment snapshot. Completion gate not met.                                         |

## #1412 root (integrated acceptance AC-01–15)

Not accepted. Met only for the published subset: native allowlisted routes without Medusa or a
generic proxy (AC-01), a real inbound OAuth2 issuer and validator (part of AC-02), an owner-resolved
Retail Market context (part of AC-05), anonymous Product reads, own Consent withdrawal (part of
AC-08), configured limits and redacted diagnostics (part of AC-10, AC-11). Not met: the rest of Guest
reads and Pricing (AC-03, AC-06, AC-07), B2B beyond the published Counterparty routes (part of
AC-04), preference and invitation Actions (AC-08, AC-09), measured limits (AC-10), owner closures
(AC-12), deployed E2E report (AC-13), approved handoff wording (AC-14), branch acceptance (AC-15).
Published scope changes no downstream `PARK` or `LATER` gate.

## Sub-issue count

Of the 15 sub-issues #1413 to #1427, one is done: the #1415 decision. The other 14 are partial.

## Parent roll-ups

- **#1413 / #1415 — contracts and compatibility.** The contract is native and versioned
  (inventory, error catalogue and examples). The approved 1C scope is partly unpublished. No
  compatibility work exists or is planned.
- **#1416 — connection, customer, context.** The Retail and B2B signed-in paths are proven locally end
  to end. Anonymous public Product reads are proven; Guest purchasing is not. Rows ID-01–09: seven
  PASS.
- **#1421 — reads and changes.** Anonymous Product list and detail with availability, Retail and
  Counterparty profile, address book, payment term and Consent reads, Counterparty access changes and
  Consent withdrawal. No price or invitation operation can be used. Rows RD-01–07: one PASS;
  ACT-01–07: five PASS.
- **#1424 — errors, data protection, takeover.** The mechanisms exist and are proven in part; of
  RD-08–10 and SEC-01–04 only SEC-04 passes. Takeover by a next team is possible only for the
  published routes and only as development input.
