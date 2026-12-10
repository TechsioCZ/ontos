# D22 Messaging Adapter: decision register (audit of #1598 / PR #2211)

Source: `pr-2211-d22-spec-vs-code-audit.md` and its raw lanes in `pr-2211-d22-audit-raw/` (local files, not committed). Finding ids (`T1-1`, `T2-5`, …) refer to the audit. The audited merge is
`24eeb00751`.

**Taken 2026-12-08.** The user answered the twelve open questions of the audit in one reply ("for all 12 do all
recommend"). Where the audit offered no single recommendation, the planner's recommendation below is what was adopted. The
person answering acted as product owner and HITL for this remediation. For AD-6 that is recorded as such; it is **not** a
sign-off of the Privacy module owner. AD-11 and AD-12 name a **role**, not a person.

These ids are local to this register. The D24 documents use `AD-n` for a different register; where code cites
`docs/pr-2211-d22-audit-decisions.md`, this file is meant.

Where each decision lives in code today is stated in the last column. Delivery status, commits and tests per finding are in
[the acceptance evidence](../app/docs/evidence/1598/acceptance.md), not here.

| AD | Findings | Question | Decision | Anchor in code |
| --- | --- | --- | --- | --- |
| AD-1 | T2-5 | #1752 was built by deleting D21's source-processing Privacy path. Restore it, or rule that D22 supports only pre-verification subjects? | **Restore** the source-processing Privacy consumer for `SOURCE_ASSERTED` and `PARTY_TARGET`, carrying the Privacy intended-use reference. | `communications/src/integrations/privacy-eligibility-gate.ts`; Read `privacy.core.source-processing-eligibility` v2; workload `privacy.core.communications-source-processing-check` |
| AD-2 | T2-10 | Create and Resend refuse `APPROVED_RECIPIENT_DISCOVERY` and other reference shapes that #326 still publishes. | **Restore** #326 Create and Resend as before D22: accept the published delivery bindings again; stop only the D22 message that has no contact. | `commerce-customer-context/src/actions/invitation-action-support.ts`, `invitation-contact-reference.ts` |
| AD-3 | T3-10, T3-11 | OD-4 (Portal Auth verification re-send) was built differently from the approved read-only observation. | **Rebuild** OD-4 as the approved read-only observation with no provider call; retire the three Auth columns by forward migration; restore the DIRECT re-send on an enrollment replay. The migration shipped keeps the columns unused and drops them in a later release (rolling deploy, see Deviations). | `portal-auth-account-creation-reconciliation.ts`; `api/portal-auth/provider/account-create.ts` |
| AD-4 | T2-6 | A permanent bounce through account X blocks account Y, and a delivery through Y lifts the block. | **Per account.** The address block is scoped to `provider_key` (account and environment). | migration `20261208221736_provider-account-scoped-block`; `providerBlocks` in `communications/src/handoff/audience-group.ts` |
| AD-5 | T3-27 | `dropCause: PROVIDER_SUPPRESSION_LIST` was added to the #1402 owner contract without a #1402/#1396 decision. | **Remove** `dropCause` from the #1402 contract; a suppression-list drop is a `DROPPED_BY_PROVIDER`. The subtype stays in provider evidence only. | `communications-contracts/src/message-handoff.ts` (comment on `DROPPED_BY_PROVIDER`); `messaging-adapter/src/resend-callback.ts` |
| AD-6 | T2-3 | An acknowledgement or a human claim can mark a Privacy External Obligation `ACHIEVED`. | **Approved:** typed obligation evidence (`ACKNOWLEDGEMENT`, `APPROVAL`, `EXECUTION_EFFECT`); `ACHIEVED` and `PARTIAL` need an `EXECUTION_EFFECT`. Approved by the user as PO/HITL. | `privacy/shared/domain/external-obligations.ts` |
| AD-7 | T4-1, T3-43 | The generated-module-API guard was relaxed for any version; `portal-auth-issuance-source` changed shape but kept `'1'`. | **Approve versions above 1**, with the strict negative tests restored; `portal-auth-issuance-source` is published as `schemaVersion '2'`. | `scripts/generated-module-api-boundary.mts` (`PLAIN_SCHEMA_VERSION`, `hasMatchingPublishedSchemaVersion`); `portal-auth-contracts/src/apis/portal-auth-issuance-source.ts` |
| AD-8 | T4-2 | A Core route kind `bindsCaller` was added for the delivery-state Read. | **Keep** it, recorded as approved, with a test that no other route can set it. | `core-runtime/src/execution/core-route.ts`, `modules/module-operation-execution.ts`; `tests/unit/execution-core-route.test.ts` |
| AD-9 | T4-6 | One malformed webhook entry stops sending for every Tenant. | **Isolate:** a malformed entry blocks only the Tenant (and sender) it names; a whole value that cannot be parsed at all stays globally fail-closed. | `messaging-adapter/src/webhook-routes.ts` |
| AD-10 | T2-1 | The public webhook route is mounted with no effective body, rate or concurrency protection. | **Flag, default off:** a code-level body limit before buffering, rate-limited refusal logs, and the route is mounted only when a deployment flag is on. Ingress rate and concurrency limits must exist before the flag is turned on. No endpoint is registered at Resend today, so "off" costs nothing. | `communications/api/provider-webhook/ingress.ts`; flag `ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOK_ENABLED` |
| AD-11 | T2-4 | Who answers for the provider-side Privacy obligation? | **The Communications module** (the D22 Messaging Adapter owner), handed over through Privacy's obligation path. Privacy stays the process owner. A role, not a named person. | `communications-contracts/src/privacy-owner/outcome.ts` (provider-side obligation descriptor) |
| AD-12 | T3-32 | Who owns the sealed invitation proof material and its retention? | **commerce-customer-context** (the #326 invitation owner). The retention rule is handed to Privacy as an open retention obligation. No automatic destruction. A role, not a named person. | CCC Read `privacy-retention-obligations`; `commerce-customer-context/README.md` |
| (PR text) | T1-1 | The merged PR #2211 text says "Fully met 47/47". | **Do not touch** the merged PR. A corrected text is drafted in [pr-2211-d22-audit-remediation-pr-draft.md](pr-2211-d22-audit-remediation-pr-draft.md). | none |

## Rulings that stay in force

The fifteen owner rulings and OD-2…OD-6 recorded in the D22 design notes stay as the audit took them. A finding covered by
one gets no code change and an honest gap row in the evidence (T3-1, T3-16, T3-19, T3-25, T3-35, T3-40, and the covered part
of T2-2, T3-5, T3-28, T3-38).

## Deviations from the decision text, found while implementing

- **AD-3, columns.** The decision says retire the three Auth columns by forward migration. A `DROP COLUMN` in the same
  release would break a rolling deploy and a rollback, so the shipped migration keeps `verification_possible_submissions`,
  `verification_refused_submissions` and `verification_send_claimed` as unused legacy columns and adds only new ones. They are
  dropped in a later release.
- **AD-10, scope.** The flag gates the route's mounting. The per-request access log line of the host is not bounded by this
  change; that belongs to the ingress configuration.

## Not decided here

- Provider-side Privacy limits beyond what AD-11 hands over, and the production Privacy values: Privacy owner and OD-6.
- A typed evidence issuer is a claim made by the caller, not a proof; making it a proof needs a Privacy design decision that
  nobody has taken.
