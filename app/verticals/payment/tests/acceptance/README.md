# Payment acceptance evidence (#1153, #1159)

The tests are the record. This file says at which level they prove Payment and provider behaviour, and what no
test proves.

## Evidence levels

| Level        | Where                                                                                                     | Proves                                                                                       |
| ------------ | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| unit         | `tests/unit`                                                                                              | Mapping, money, correlation, signature, HTTP policy, owner rules                             |
| fixture (L2) | `tests/unit/psp-conformance-matrix.test.ts`, `tests/unit/*-adapter.test.ts`, bodies in `tests/fixtures/*` | The production adapters over a recorded HttpClient answering with documented provider bodies |
| native (L3)  | `tests/integration`, `apps/shell-super-app/tests/integration/payment-gateway-ingress-native.test.ts`      | Native PostgreSQL and the Core runtime boundary; the Shell relay on the real Modern server   |
| sandbox (L4) | `tests/sandbox` (see its README)                                                                          | Real provider sandboxes, opt-in; a scenario without credentials is NOT RUN, never passed     |
| live (L5)    | none                                                                                                      | Production cutover is out of scope                                                           |

No fixture result is sandbox or native evidence. In the executor, notification and recovery suites the provider
adapter is a scripted fake, so they prove Payment and C17 owner behaviour, not provider behaviour.
`psp-gateway-chain-native-postgres` and the refund recovery cases of `psp-recovery-postgres` run the production
adapters over recorded documented bodies.

Owner tests decide Principal Permission with the scripted Core test gate, not SpiceDB. Downstream owners
(Storefront, Cart, Delivery, Order, Commitment #331, Fulfillment, Billing, bank/ERP/POS/carrier transports) are
represented only by public-contract fixtures in `tests/support`. No production journey exists.

## What is not proven

- Live response shapes, provider idempotency and the Stripe default API version are proven only against documented
  bodies unless the sandbox lane ran with credentials.
- A GoPay Payments API v4 token was refused in the sandbox (HTTP 403 `Scope not allowed: payment:read`), so GoPay
  stays on REST API v3.
- **Comgate refund completion** is read only from the production settlement statement (D-P2). Sandbox payments have
  no statement, so a sandbox refund stays REFUND_PENDING. The live row shape (refund rows in `singleTransfer`, `ID od
  klienta` = our refId, `Merchant`) is unverified until one small real production refund (N10).
- Comgate form-encoded live answers and the live `DELETE` cancel path are unverified until L4
  (`src/integrations/paykit-adoption/ORIGIN.md` C-7, C-11).
- **Relay end to end.** A successful capture through the real Shell, the Core gate and the Payment release in one
  test did not run; its halves run separately. The Comgate acknowledgement content type
  (`application/x-www-form-urlencoded`) is asserted only by the Shell unit test, whose environment drops headers.
- **Driver end to end.** The real Shell -> Core A10 hop under a Payment route scope with real 409/403 bodies did not
  run in one test. `/ready` of the Payment worker does not cover the driver loop.
- No real PSP delivery reached a deployed endpoint; that needs a stage deploy. PSP IP allow-lists and stage edge
  reachability are unverified.
- The capture Action under Module States ran only against the Core gate in unit tests; the native Module State
  matrix covers the 16 C16 entrypoints.
- Outbox claim eligibility per Module State, claim leases and backoff are proven in the Core Outbox suite with a
  generic consumer, not with the Payment workers.

## Open decisions returned to PO

- **N2** The driver marks an ACKNOWLEDGED operation `OUTCOME_OVERDUE` (then INDETERMINATE) after its round budget.
  PO confirms that meaning.
- **N8** GoPay has no cancel API on REST API v3, so a GoPay cancel is the typed UNSUPPORTED outcome and ends as
  CANCEL_NOT_EFFECTED (`provider_cancel_unsupported`). The #1159 cancel requirement is unmet for GoPay. Moving to v4
  is a follow-up once GoPay confirms v4 access for the merchant. PO decides whether A6 rejects GoPay cancel.
- **N10** A Comgate refund rejected after `code 0`, or a payer-bank rejection after the statement row, has no
  machine source.
- **N14** CANCEL_CONFIRMED means "the provider states this payment can no longer be paid" for all three families,
  and stays correctable by later contrary evidence. PO confirms it once.
- **N15** Settlement and remittance are not mapped for any provider. Settlement deliveries are stored as ignored and
  create no Payment operation.
- **Privacy** Payment holds the payer contact transiently and sends it to Comgate only. The privacy declaration of
  Payment as transient processor, the providers as recipients and the frozen propose-mode commands that keep the
  contact are open.
