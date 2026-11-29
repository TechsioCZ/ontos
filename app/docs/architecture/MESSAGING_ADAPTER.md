# Messaging Adapter (step 22)

Current state of the path from an approved Communications message to an email provider, what the shared
transport does and does not do, and the gaps that later D22 issues (#1598) close. The boundary of the
shared package is fixed by [ADR-0022](../../../docs/adr/0022-optional-provider-neutral-email-delivery.md);
domain terms are in [the Communications context](../../../docs/contexts/communications/CONTEXT.md).

**No production Communications message reaches a provider today.** The email transport exists and
Communications is not composed with it. Nothing here is evidence of provider delivery.

## The shared transport (#1613)

`@app/email-delivery` (`packages/email-delivery`) is the one mailer D22 builds on. Do not add a second
one beside it.

| Public entry | Content                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------ |
| `./server`   | `EmailDeliveryService.send`, `EmailDeliveryMessage`, `EmailDeliveryReceipt` and the four tagged errors       |
| `./resend`   | `ResendEmailDeliveryLive`, `ResendEmailDeliveryConfig`, the environment parser and its `Layer`, the endpoint |

Four things that must stay apart:

| Thing                     | Owner                | What it says                                                                                     |
| ------------------------- | -------------------- | ------------------------------------------------------------------------------------------------ |
| One submission            | the transport        | One `send` makes at most one provider request. No retry, no queue, no memory of earlier calls    |
| Submission receipt        | provider, relayed    | `{ accepted: true, id }`: the provider took the API submission. Not delivery, not a read         |
| Stored intent and attempt | Communications (D21) | Message Intent, Delivery Attempt, provider observations: the only business history               |
| Next attempt              | Communications (D21) | Recovery decides it from proven non-acceptance or proven non-submission. Never from an error tag |

A second `send` with the same message is a second provider request. An idempotency key is forwarded
when the caller supplies one and is not a send approval.

### What `send` through Resend answers

| Situation                                                     | Answer                                                    | Request made |
| ------------------------------------------------------------- | --------------------------------------------------------- | ------------ |
| Unusable API key, sender or endpoint                          | `EmailDeliveryUnavailable` `configuration`                | no           |
| Invalid recipient, subject, body or idempotency key           | `EmailDeliveryInvalidMessage`                             | no           |
| 2xx with an id of 1 to 256 characters                         | receipt                                                   | yes          |
| 2xx whose body cannot be read or carries no usable id         | `EmailDeliveryAcceptanceIndeterminate` `response_invalid` | yes          |
| Connection or transport failure                               | `EmailDeliveryAcceptanceIndeterminate` `transport`        | possibly     |
| No complete answer within the timeout (10 seconds by default) | `EmailDeliveryAcceptanceIndeterminate` `timeout`          | possibly     |
| 5xx                                                           | `EmailDeliveryUnavailable` `provider_unavailable`         | yes          |
| 429                                                           | `EmailDeliveryRejected` `rate_limited`                    | yes          |
| Any other status below 500                                    | `EmailDeliveryRejected` `provider_rejected`               | yes          |

The last row is too wide: it includes HTTP 408 and 409, which do not prove a refusal. See the gaps.

Proof: `packages/email-delivery/tests/unit`.

### Who uses it

- Commerce Portal Auth sends its three messages directly
  (`verticals/commerce-customer-context/api/portal-auth/provider/transactional-email.ts`), without an
  idempotency key and without Communications.
- Communications imports the package for types only. Its production handoff is
  `unavailableMessageHandoffLayer`, which answers `NOT_ATTEMPTED` / `NO_ADAPTER_CONFIGURED`
  (`verticals/communications/src/composition/owner-ports.ts`).
- Lean Core, staff Auth and the Shell neither depend on nor import the package
  (`scripts/tests/communications-core-absence.test.mts`).

## Gaps and their owners

| Gap                                                                                                           | Issue                        |
| ------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| The adapter's input is private to Communications and carries no content or call authority                     | #1617                        |
| No adapter translates transport answers into `MessageHandoffOutcome`; production composes the unavailable one | #1619, #1649                 |
| Content, original address and Auth link or code are not released to a transport                               | #1618, #1631 to #1636        |
| No Communications-side workload admits provider observations in a deployment                                  | #1622                        |
| One process-wide key, sender and endpoint; no tenant or account binding; the package sets no redirect policy  | #1638                        |
| No provider, account or environment is stored with the attempt before the call                                | #1641, #1656                 |
| No attempt-scoped idempotency key and no stored digest of what was sent                                       | #1643                        |
| 408, 409 (and 3xx when redirects are not followed) are answered as a proven rejection                         | #1649                        |
| Resend ids may be 256 free characters; `ProviderRef` allows 200 restricted ones                               | #1650                        |
| No provider callbacks, signature checks or event correlation                                                  | #1651 to #1655               |
| No reconciliation of an unknown outcome                                                                       | #1657 to #1660               |
| The neutral message has no attachment field                                                                   | #1666 to #1669 (#1668 later) |
| No end-to-end proof with a real adapter, and no live provider evidence                                        | #1678 to #1682               |
