# Payment gateways (GoPay, Stripe, Comgate)

> [!IMPORTANT] This document owns the gateway protocol, the Launch capability matrix, and the notification contract of the `payment.core` gateway adapters. Payment state, approval and the Payment Operation lifecycle are owned by Payment. A gateway never writes Payment state directly.

The adapters are owner-private external HTTP adapters inside `payment.core` (`verticals/payment/src/integrations/`), following the [ARES](./ares.md) pattern.

## Governed apply path

Provider facts reach Payment only through the public A8 `accept-payment-observation` Action.

- A worker calls A8 with a `RegisteredWorkload` assertion, never with a human session.
- That path works only when the original admission of the delivery was workload-admitted. Those originals are the capture Action and A10 `request-payment-operation-recovery` when the reconciliation driver calls it.
- Evidence the executor gets from a human-admitted origin stays in the C17 evidence table as `PENDING_SUBMISSION`. It is reconciliation debt until a workload-admitted recovery submits it.
- The shared gateway client only sends the request. Shell checks the Tenant, the claimed delivery, the original invocation, its company and the rule for the request.
- A worker that runs per company names that company. Shell binds it to the company of the original admission and refuses any other company.
- Route scopes for the relay and the driver are described in [Authorization](../architecture/AUTHORIZATION.md).
- There is no owner-local bypass and no toggle.

## Reconciliation debt

```text
driver (integration principal, payment.provider-reconciliation)
  -> Read gateway-reconciliation-debt   (operation, payment, ledger state, pending evidence, recommended trigger)
  -> A10 request-payment-operation-recovery   (workload admission)
       -> recover-gateway-operation worker
            LOOKUP or REPLAY at the provider
            append evidence
            submit pending evidence via A8 when the origin was workload-admitted
```

- Lost responses, unknown outcomes and unsupported cancels all stay visible as debt until evidence is accepted.
- Nothing is dropped as a silent failure. A delivery is completed only when no retry can still change the outcome.

The driver is the only thing that asks A10 for a recovery of a debt row. It makes no provider call, chooses no recovery mode and never marks anything resolved. After its last round a person owns the debt.

`/ready` does not cover the driver loop. A defect that ends the driver does not stop the host and does not turn `/ready` red. Watch the driver's log lines.

## Provider limitations

- **GoPay cancel.** GoPay's API v3 has no cancel for a standard payment. The attempt is recorded as "cancel not effected" and the collection is not erased. There is no fallback to another operation (N8).
- **GoPay refund.** The refund answer names only the payment, so completion comes from the payment's refund history. History rows carry their own id, not the payment id, and a date without a time, so neither ties a row to a request; Payment therefore proves a refund by the single row that is new since a baseline read before sending.
  - If GoPay's answer to the refund was lost, the refund is never confirmed from the history: a matching new row shows that a refund of that amount exists, not that this request made it (a refund made outside OntOS looks the same). It stays an unknown outcome to reconcile.
  - This works only because a new GoPay refund waits until the previous refund of the same payment is confirmed or not effected. A refund made outside OntOS during that window of a different amount reads as a conflict; one of the same amount while OntOS's own refund made no row would be taken as OntOS's refund.
- **Comgate refund.** Comgate's send answer alone never proves a refund. Proof comes only from the production settlement statement; sandbox refunds stay pending. The statement assumptions not yet verified against live data are listed in `verticals/payment/src/integrations/paykit-adoption/ORIGIN.md` (N10).
- **Comgate collect.** Built; the live sandbox run is pending (N13).
- Settlement and remittance data are not mapped in Launch for any provider (N15).

## Notification relay and provider setup

Providers send notifications to the Shell relay at a per-binding URL that Payment builds from `ONTOS_PAYMENT_NOTIFICATION_BASE_URL`. The route key in that URL routes a request, but it is not a credential.

Per provider:

- **GoPay:** automatic. Payment sends the URL in each payment create call. No separate setup is needed.
- **Stripe:** the operator creates a webhook endpoint in the Stripe account with the binding's URL. The endpoint's signing secret (`whsec`) goes into that binding's `ONTOS_PAYMENT_PROVIDER_CREDENTIALS` entry as `webhookSigningSecret`.
- **Comgate:** the operator sets the binding's URL as the Result URL of the shop connection in the Comgate client portal. Payment does not send that URL with each payment.

An authentic event that OntOS does not act on is still acknowledged, so the provider is not asked to resend it forever.

Known gaps:

- The Modern BFF host parses every `application/json` body before routing. Invalid JSON gets its own 400 `Invalid JSON request body`, and the whole body is read before the 413 limit applies.
- The framework access log records the full request path, so the route key appears in logs. Redaction belongs to the framework, not to Payment, and is open.

## Sandbox runs

Scenarios, variables and hosted-page instruments are in `verticals/payment/tests/sandbox/README.md`. Before a run:

- A GoPay test merchant that is not an OntOS account is used only with the user's agreement.
- A headless browser agent may complete hosted pages, with at most two browser sessions at once. Headed browsers are not used.
- Test contacts use fake values only.

## Open product and owner items (plan §7)

- **N2** Approval of the workload admission for A10 and the payment-to-payment self call. Blocker if the delegation probe fails.
- **N3** Credential storage in one redacted JSON, and who rotates it.
- **N4** Admin preset coverage. Payment's permissions reach the full-access role only through a catalog release on main.
- **N5** Source authorities and principals (operator setup, relay, driver, receiving system principal per tenant).
- **N6** Stripe without the SDK, as the "official" webhook verification.
- **N7** Release intent: Payment must be in the application release intent file. Without it, the driver never runs in host mode.
- **N8** GoPay cancel stays unsupported on API v3 and ends as "cancel not effected". The product owner accepts that or rejects GoPay cancel at A6. API v4 has a cancel, but it returns only once GoPay confirms v4 access for the production merchant.
- **N10** Comgate refund proof: statement lookup is built. Production proof needs one real refund and a product owner decision. Blocks Comgate refund conformance until then.
- **N12** Wording and location of the licence notice for the PayKit adoption.
- **N13** Sandbox accounts and a human operator for the live-sandbox run.
- **N14** Meaning of "cancel confirmed" for a collection that was never sent. The owner confirms it once for all three providers.
- **N15** Settlement and remittance mapping. Deferred for all three providers.
- **Privacy** Declare Payment as a transient processor, with Comgate as the only recipient. Payer contacts are kept for up to 48 hours.
