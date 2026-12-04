# PayKit SDK adoption record

- Upstream: https://github.com/payrouteshq/paykit-sdk at `c8f11bf8005ff0ca1a5821042731979774e266bc` (merge of PR #70, 2026-09-04).
- Package versions at snapshot: `@paykit-sdk/core` 1.3.4, `@paykit-sdk/stripe` 1.3.3, `@paykit-sdk/gopay` 1.3.4, `@paykit-sdk/comgate` 1.3.4.
- Declared licence: SPDX `ISC` (root and package `package.json` files, and the Stripe, GoPay and Comgate READMEs). Author in `package.json`: Emmanuel Odii.
- Licence file: upstream has no `LICENSE` file and no copyright line in source. The `LICENSE` here is the ISC text with `Copyright (c) Emmanuel Odii and PayKit contributors`. **Open question N12:** wording and location of this notice await legal confirmation.

Adoption means reading the ranges below as reference for OntOS-owned code. Source is rewritten; no upstream code is copied verbatim, except where a later import records otherwise here.

## Adopted ranges

Line ranges refer to the upstream commit above. `P:` means `packages/paykit/src/`.

- `P:error.ts` (334): error classes, adapted into OntOS typed failures (UNSUPPORTED / UNAVAILABLE / INDETERMINATE / CONFLICT). The GitHub-pointing messages at 43-64 are dropped.
- `P:http-client.ts` (158): HTTP client for GoPay and Comgate. Retry policy rewritten (G-1).
- `P:oauth2-token-manager.ts` (187): GoPay OAuth2 `client_credentials` token cache, one instance per Provider Account Binding. GET branch (126-130) dropped.
- `P:tools/classify-error.ts` (39): HTTP status and network classification, as transport input only.
- `P:tools/utils.ts` (284), partial: `Result`/`OK`/`ERR` (11-23), `executeWithRetryWithHandler` (64-106), `buildError` (108-114), `validateRequiredKeys` (116-145), `schema<>()` (166-175), `omitInternalMetadata` (177-187), `stringifyMetadataValues` (200-209), `hashWebhookPayload` (277-284, see G-7).
- `packages/stripe/src/stripe-provider.ts`: retrieve, refund, webhook signature (`constructEvent`, 913-940) and checkout-session resolution (`_resolvePaymentIntentId`, 126-141), reference only for the rewrite (S-\*).
- `packages/stripe/src/utils/mapper.ts`: refund and payment inbound mapping, reference only (S-9).
- `packages/gopay/src/gopay-provider.ts` (1333): options 62-110; constructor/HTTP/OAuth 114-172; `submitPayment` 174-196; createPayment 777-885; retrievePayment 887-909; cancelPayment 975-994; createRefund 1020-1073; handleWebhook 1075-1116 (lookup only).
- `packages/gopay/src/schema.ts` (361), TS interfaces only: `GoPayPaymentBaseResponse` 1-95, `GoPayPaymentItem` 129+, `GoPayPaymentRequest` 166-361 (`preauthorization?` 358-360). Upstream has no runtime validation.
- `packages/gopay/src/utils/mapper.ts` (328): `decodeHtmlEntities` 19-25, `Payment$inboundSchema` 30-83, `Refund$inboundSchema` 318-328.
- `packages/comgate/src/comgate-provider.ts` (798): options/constructor 56-120; `_throwOnError` 122-172; createPayment 303-385; retrievePayment 415-437; cancelPayment 480-490; createRefund 495-540; handleWebhook 609-700 (shared secret, `timingSafeEqual`, status lookup).
- `packages/comgate/src/schema.ts` (345), TS interfaces only: webhook/status responses 1-90 and 162-300, `ComgateRefundResponse` 303-313, `ComgatePaymentOperationResponse` 315-345.
- `packages/comgate/src/utils/mapper.ts` (62): `Payment$inboundSchema` 11-30.

## Not adopted

- **Core:** the `PayKit` facade (`index.ts` 17-181) and its `_track` telemetry. `P:telemetry.ts` posts amounts, currency, status and provider to an external endpoint and must never be adopted (G-4). Also `P:server/*`, `P:provider-schema.ts`, customer and billing resources beyond the payee fields, `P:resources/metadata.ts` (the `__paykit` convention), the `P:webhook-provider.ts` dispatcher (only its input shape idea was kept), and `safeEncode`/`safeDecode`, `parseJSON`, `getURLFromHeaders`, `refundReasonMatcher` from `P:tools/utils.ts`.
- **Stripe:** `createCheckout`/`retrieve`/`update`/`deleteCheckout` (143-279); customers (284-354); subscriptions (356-478); `updatePayment` (654-704); `capturePayment` (798-818); off-session and stored-method branch of `createPayment` (559-651); invoice, customer and subscription webhook branches (958-1099).
- **GoPay:** checkout (198-340); customers (342-369); subscriptions and recurrence (371-775); `capturePayment` (922-973); `updatePayment` (999-1018); subscription and invoice webhook branches (1212-1292).
- **Comgate:** `createCheckout` (174-235); `capturePayment` and preauth confirm (439-478); subscriptions and customers (266-301, 542-607); `deletePayment` (397-413); invoice mapping (`utils/mapper.ts` 35-61); `invoice.generated` (773-778).
- **Other packages:** `adapters/medusajs`, `examples/medusa-shop` (MIT, Medusa), `react`, `registry`, `custom-provider`, `apps/*`, root tooling, the other 13 providers, and the stray `packages/comgate/pnpm-lock.yaml`.
- **Dependencies:** no upstream npm package and no zod. External SDK use is a separate payment-vertical decision.

## Donor gaps and OntOS changes

Gap ids are cited from code and tests.

Shared core:

- G-1 mutations retried blindly: reads retry within a small bound; mutations are sent once; an ambiguous outcome is OUTCOME_UNKNOWN.
- G-2 unparseable 2xx hidden as error: on a mutation it is OUTCOME_UNKNOWN.
- G-3 status lost in string errors: any status is returned for classification; failures carry fixed reason codes only.
- G-4 telemetry: not adopted; no telemetry, no body logging.
- G-5 one credential set per instance, debug logging: one binding per adapter; credentials and the GoPay token cache per binding revision; no body or metadata logging.
- G-6 DTOs lack fact kind, target, status and environment: provider-neutral result and evidence types carry them.
- G-7 webhook identity is a content hash: identity comes from the provider's delivery and object ids; `hashWebhookPayload` is not used for identity.

Stripe:

- S-1 capture method chosen by caller: always `automatic`.
- S-2 `setup_future_usage: off_session`: never sent.
- S-3 saved-card reuse and off-session charge: removed (no customer lookup, `off_session` or `payment_method`).
- S-4 no idempotency key: `Idempotency-Key` derived from the operation.
- S-5 raw amounts: exact minor units, no float, no rounding.
- S-6 returned amount not checked: `amount_received` and currency checked against the operation.
- S-7 transport errors read as "not found": 404 is INDETERMINATE; network and auth errors are UNAVAILABLE.
- S-8 expire and cancel mapping: cancel is session expire; CANCEL_CONFIRMED only after a confirming lookup.
- S-9 refund status dropped: kept; `refund.created`, `refund.updated`, `refund.failed` and `charge.refunded` mapped.
- S-10 signature and livemode: own `v1` HMAC check written from the documented scheme (no Stripe SDK); `livemode` must match.
- S-11 checkout session to payment intent: read-only lookup with expansion.
- S-12 invoice and customer events become Billing: never mapped; ignored and acknowledged.
- S-13 coarse event mapping: qualified mapping of session and payment intent events.
- S-14 unsafe casts: every response schema-decoded.
- S-15 environment sniffed from key: environment from the binding; key prefix must match, else UNAVAILABLE.

GoPay:

- G-P1 direct capture: kept; no capture call.
- G-P2 random `order_number`: it is the operation's order reference.
- G-P3 local refund id as proof: refund result is pending, confirmed or not effected; the history read decides.
- G-P4 raw amount and currency: exact minor units; response amount and currency checked.
- G-P5 hardcoded CZK fallback: currency always sent as `CZK`; reported currency kept as reported.
- G-P6 callback trusted as state: callback is a trigger only; state read again; goid and order reference checked.
- G-P7 refunded treated as canceled: collection proven when refunded; refund evidence kept separately.
- G-P8 void on a non-preauthorized payment: cancel is UNSUPPORTED (N8).
- G-P9 mutation retries: mutations sent once; the OAuth token POST is a read.
- G-P10 unsafe casts: every response schema-decoded.
- G-P11 PII in description, lang default, id hash: no email in `order_description`; no lang default; identity from the provider id.
- G-P12 refund history attribution (phase 2): history rows cannot bind to a request, so a baseline is read before the send and a refund is confirmed only by exactly one new matching `SUCCESS` row; a lost refund response is never confirmed from the history.

Comgate:

- C-1 preauth and capture path: standard create only.
- C-2 hardcoded CZK and echoed request values: response currency and amount checked against the operation.
- C-3 random refund id: refund send is REFUND_PENDING; completion only from the production statement (C-13, N10).
- C-4 retrieve always fails validation, cast response: lookup schema-decoded.
- C-5 non-zero codes treated as success: only code 0 is success.
- C-6 push rejected on status mismatch: push verified by secret, merchant and environment; lookup wins; mismatch recorded, not rejected.
- C-7 form-encoded status response: decoder chosen by content type; live form unverified until the L4 sandbox run.
- C-8 JSON inside `refId`: `refId` is the plain operation order reference.
- C-9 raw amounts: exact minor units within Comgate's price range.
- C-10 mutation retries: mutations sent once; the status read may retry within a bound.
- C-11 two cancel paths: only the transaction-id `DELETE`, then a confirming status lookup; live path unverified until the L4 sandbox run.
- C-12 environment from `isSandbox`: `test` flag must match the binding environment.
- C-13 refund proof by statement (phase 2, D-P2): production settlement statement only; sandbox makes no call.

Statement assumptions not yet verified against live data: refund rows in the JSON `singleTransfer` (the CSV export is the fallback with the same columns); the refund reference as `ID od klienta` on live refund rows; the meaning of `ID ComGate` on refund rows (not used for matching); the shape of a reversal row after a rejection; the amount format beyond the samples; and the meaning of code `1400` and of an empty `transferList` (204).

## Rule

Every later manual upstream source import requires a full C17 conformance rerun (#1159). Any import must cite the line ranges in this record, and the record must be updated with the new commit and gap entries before the import is merged.
