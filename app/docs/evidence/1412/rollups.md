# D24 roll-ups and per-issue verdicts

Same revision, statuses and limits as the [acceptance evidence](acceptance.md). **No D24 issue is
ready to be closed as accepted except the #1415 decision.** A verdict here closes nothing.

## Verdict per sub-issue

| Issue | Verdict         | Delivered                                                                                            | Missing                                                                                                                                                                           |
| ----- | --------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #1413 | Partial         | Native edge, versioned contracts, separate identities, exact owner operations for published routes.  | Product, price, consent, payment term and B2B families; owner gates; examples.                                                                                                    |
| #1414 | Partial         | Edge unit, channel generator, inventory of the 13 mounted routes, no generic Action path.            | The same families; examples; negative cases for every route.                                                                                                                      |
| #1415 | Done (decision) | No Medusa route, DTO, SDK or facade; ADR-0033 excludes it.                                           | Follow-up only: ADR-0017 and Commerce guidance still permit an optional facade. No test sends a legacy-shaped request.                                                            |
| #1416 | Partial         | Application identity, Retail customer, Market context and Retail Permission are separate.            | Everything open in #1417–#1420.                                                                                                                                                   |
| #1417 | Partial         | OAuth2 client credentials, trusted Storefront binding, next-request revocation, rotation.            | No operator path to enrol or revoke the workload binding outside stage; ID-02/03 gaps; write access class not rechecked at token exchange; no deployed or measured configuration. |
| #1418 | Partial         | Portal session possession and handoff for Retail; no Guest downgrade.                                | Public Guest Product read; Guest evidence; B2B; revoked auth binding and expired session composed.                                                                                |
| #1419 | Partial         | Current application and Channel, Market context, trusted seller, the customer’s own Retail subjects. | Pricing and Guest purchasing context (#895); Purchasing Subject for B2B; multi-Market composed; reconciliation beyond `/me`.                                                      |
| #1420 | Partial         | Retail Binding and atomic Permission enforced per request; single revocation.                        | Public Guest authorization, B2B, Consent, payment term preference; per-route two-profile proof.                                                                                   |
| #1421 | Partial         | Context, the customer’s profile list, Retail profile/address reads and changes; Problem Details.     | See #1422 and #1423.                                                                                                                                                              |
| #1422 | Partial         | Allowlisted context, profile list and Retail reads; Catalog owner customer reads (not published).    | Product list, detail and variants; visibility; 1A partial answers and notices; Price; Availability; Consent; preferences; B2B; content.                                           |
| #1423 | Partial         | Seven saved address Actions, forwarded once with the storefront key.                                 | Consent, payment term preference, invitations and access Actions; composed recovery outcomes; commit resolution.                                                                  |
| #1424 | Partial         | Typed errors, redacting request record, this evidence.                                               | #1425, #1426, #1427 each open; owner gates.                                                                                                                                       |
| #1425 | Partial         | Versioned error and notice catalogue, owner mapping, no cache, per-route deadline and size/budget.   | Rate and concurrency limits; measured values; composed limit tests; cache inventory beyond "none"; approval of proposed codes.                                                    |
| #1426 | Partial         | Correlation, allowlisted request record, redaction (unit; Shell token logs integration).             | Composed trace and redaction proof; diagnostic access rules; retention inventory under Privacy #509.                                                                              |
| #1427 | Partial         | Composed context and Retail path; evidence and handoff.                                              | Most matrix rows, owner gates, deployment snapshot. Completion gate not met.                                                                                                      |

## #1412 root (integrated acceptance AC-01–15)

Not accepted. Met only for the published subset: native allowlisted routes without Medusa or a
generic proxy (AC-01), a real inbound OAuth2 issuer and validator (part of AC-02) and an
owner-resolved Retail Market context (part of AC-05). Not met: Guest reads and Pricing (AC-03, AC-06,
AC-07), B2B (part of AC-04), Consent, preference and invitation Actions (AC-08, AC-09), measured
limits and diagnostics (AC-10, AC-11), owner closures (AC-12), deployed E2E report and complete
handoff (AC-13, AC-14), branch acceptance (AC-15). Published scope changes no downstream `PARK` or
`LATER` gate.

## Parent roll-ups

- **#1413 / #1415 — contracts and compatibility.** The contract is native and versioned
  (inventory and error catalogue). The approved 1C scope is mostly unpublished. No compatibility work
  exists or is planned.
- **#1416 — connection, customer, context.** The Retail signed-in path is proven locally end to end.
  Guest and B2B are not. Rows ID-01–09: one PASS.
- **#1421 — reads and changes.** Retail address book and profile only. No Product, price,
  availability, consent, preference, invitation or access operation can be used. Rows RD-01–07 and
  ACT-01–07: one PASS.
- **#1424 — errors, data protection, takeover.** The mechanisms exist; their composed proof is
  incomplete (RD-08–10, SEC-01–04: no PASS). Takeover by a next team is possible only for the
  published routes and only as development input.
