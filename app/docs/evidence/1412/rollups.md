# D24 roll-ups and per-issue verdicts

Same revision, statuses and limits as the [acceptance evidence](acceptance.md). **No D24 issue is
ready to be closed as accepted except the #1415 decision.** A verdict here closes nothing.

## Verdict per sub-issue

| Issue | Verdict         | Delivered                                                                                                                                                          | Missing                                                                                                                                                                               |
| ----- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #1413 | Partial         | Native edge, versioned contracts, separate identities, exact owner operations for published routes.                                                                | Price and invitation families; Consent proof; owner gates; examples.                                                                                                                  |
| #1414 | Partial         | Edge unit, channel generator, inventory of the published routes, no generic Action path.                                                                           | Price families; examples; negative cases for every route.                                                                                                                             |
| #1415 | Done (decision) | No Medusa route, DTO, SDK or facade; ADR-0033 excludes it.                                                                                                         | Follow-up only: ADR-0017 and Commerce guidance still permit an optional facade. No test sends a legacy-shaped request.                                                                |
| #1416 | Partial         | Application identity, Retail and B2B customer, Market context and owner Permissions are separate.                                                                  | Everything open in #1417–#1420.                                                                                                                                                       |
| #1417 | Partial         | OAuth2 client credentials, trusted Storefront binding, next-request revocation, rotation, an operator command for workload bindings (not run here).                | No deployed or measured configuration.                                                                                                                                                |
| #1418 | Partial         | Portal session possession and handoff for Retail and B2B; no Guest downgrade; public Product reads without any session.                                            | Guest evidence for purchasing.                                                                                                                                                        |
| #1419 | Partial         | Current application and Channel, Market context, trusted seller, the customer’s own Retail and Counterparty subjects.                                              | Pricing and Guest purchasing context (#895).                                                                                                                                          |
| #1420 | Partial         | Retail Binding and Permission, and Counterparty Commerce Permission, enforced per request with revocation; public Product reads admitted by each owner.            | Consent proof, payment term preference.                                                                                                                                               |
| #1421 | Partial         | Context, subjects, Retail and Counterparty profile, address and payment term reads and changes; Problem Details.                                                   | See #1422 and #1423.                                                                                                                                                                  |
| #1422 | Partial         | Allowlisted context, subject, Retail and Counterparty reads, payment terms; anonymous Product list and detail under Assortment visibility.                         | Variant facts beyond identifiers; 1A partial answers for Price, Availability and content; Consent proof; customer-specific visibility; staff visibility policy beyond the whole shop. |
| #1423 | Partial         | Saved address and Counterparty access Actions, forwarded once; one effect per key and unconfirmed outcomes proven.                                                 | Consent proof, a successful payment term preference, invitations; commit resolution; no Action can park a proposal.                                                                   |
| #1424 | Partial         | Typed errors, redacting request record, this evidence.                                                                                                             | #1425, #1426, #1427 each open; owner gates.                                                                                                                                           |
| #1425 | Partial         | Versioned error and notice catalogue, owner mapping, no cache, deadline, size, attempt and in-flight limits, composed boundary proof.                              | Request-rate limit; measured values; approval of proposed codes.                                                                                                                      |
| #1426 | Partial         | Correlation and trace context to owners, request record with partial outcomes, owner records of Reads and of refused and failed changes, composed redaction check. | Diagnostic access rules; retention inventory under Privacy #509; a rate view or metrics export; unexpected-failure causes still logged in full by owners, Core and Shell.             |
| #1427 | Partial         | Composed context, Retail, B2B, payment term, Action, diagnostics and bounds proofs; evidence and handoff.                                                          | RD-08 partial; Price, Availability, content and invitation rows; Consent run; owner gates; deployment snapshot. Completion gate not met.                                              |

## #1412 root (integrated acceptance AC-01–15)

Not accepted. Met only for the published subset: native allowlisted routes without Medusa or a
generic proxy (AC-01), a real inbound OAuth2 issuer and validator (part of AC-02), an owner-resolved
Retail Market context (part of AC-05) and anonymous Product reads. Not met: the rest of Guest reads and
Pricing (AC-03, AC-06, AC-07), B2B beyond the published Counterparty routes (part of AC-04), Consent, preference and invitation Actions (AC-08, AC-09), measured
limits and diagnostics (AC-10, AC-11), owner closures (AC-12), deployed E2E report and complete
handoff (AC-13, AC-14), branch acceptance (AC-15). Published scope changes no downstream `PARK` or
`LATER` gate.

## Parent roll-ups

- **#1413 / #1415 — contracts and compatibility.** The contract is native and versioned
  (inventory and error catalogue). The approved 1C scope is partly unpublished. No compatibility work
  exists or is planned.
- **#1416 — connection, customer, context.** The Retail and B2B signed-in paths are proven locally end
  to end. Anonymous public Product reads are proven; Guest purchasing is not. Rows ID-01–09: seven
  PASS.
- **#1421 — reads and changes.** Anonymous Product list and detail, Retail and Counterparty profile,
  address book and payment term reads, and Counterparty access changes. No price, availability,
  preference or invitation operation can be used; Consent is not proven here. Rows RD-01–07: no PASS;
  ACT-01–07: three PASS.
- **#1424 — errors, data protection, takeover.** The mechanisms exist and are proven in part; no row of
  RD-08–10 or SEC-01–04 passes. Takeover by a next team is possible only for the
  published routes and only as development input.
