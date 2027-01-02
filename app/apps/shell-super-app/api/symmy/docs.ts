import type { OrderErpConflictCode } from '@app/merchandise/contracts/record-order-erp-import';
import { SYMMY_ROUTES } from '@app/shared-contracts/symmy';
import type { SymmyRouteKey } from '@app/shared-contracts/symmy';
import { HttpApi } from '@modern-js/bff-effect/effect-client';
import { Effect, Layer } from 'effect';
import type { Schema } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { HttpApiScalar, OpenApi } from 'effect/http-api';

import { SymmyIngressGroup } from '../../shared/api.ts';

const apiKeyScheme = 'SymmyApiKey';

const tenantId = 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9';
const catalogModuleId = 'commerce.catalog';
const jsonMediaType = 'application/json';
const priceListsTag = 'Price lists';
const storefrontTag = 'Storefront catalog';
const customerGroupsTag = 'Customer groups';
const exampleCustomerId = 'ERP-CUSTOMER-0001';
/** These Shell endpoints are implemented outside the engineered SYMMY_ROUTES inventory. */
const demoRoutes = {
  demoCatalogLookup: { method: 'GET', path: '/api/symmy/v1/catalog/products', successStatus: 200 },
  demoCatalogProducts: { method: 'POST', path: '/api/symmy/v1/catalog/products/batch', successStatus: 200 },
  demoCatalogRevision: { method: 'GET', path: '/api/symmy/v1/catalog/revision', successStatus: 200 },
  demoCatalogUpdates: { method: 'POST', path: '/api/symmy/v1/catalog/products/update-batch', successStatus: 200 },
  demoCategories: { method: 'POST', path: '/api/symmy/v1/categories/batch', successStatus: 200 },
  demoMedia: { method: 'POST', path: '/api/symmy/v1/products/media', successStatus: 200 },
  demoOrder: { method: 'GET', path: '/api/symmy/v1/orders/{id}', successStatus: 200 },
  demoOrderErpDocument: { method: 'POST', path: '/api/symmy/v1/orders/{id}/erp-documents', successStatus: 200 },
  demoOrderErpImport: { method: 'POST', path: '/api/symmy/v1/orders/{id}/erp-import', successStatus: 200 },
  demoOrderErpState: { method: 'POST', path: '/api/symmy/v1/orders/{id}/erp-state', successStatus: 200 },
  demoOrders: { method: 'GET', path: '/api/symmy/v1/orders', successStatus: 200 },
} as const;
const routeDefinitions = { ...SYMMY_ROUTES, ...demoRoutes };
const pieceUnitRef = {
  moduleId: catalogModuleId,
  resourceId: '43d5c797-2b36-4877-85ad-caac3a674d9c',
  resourceType: 'commerce.catalog.product-unit',
  tenantId,
};
const wholesalePriceGroupRef = {
  moduleId: 'pricing.price-group-catalog',
  resourceId: '64cc6324-0de4-418d-bbec-7fe26077db8c',
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId,
};

const guide = `Exchange AKROS ERP data with OntOS: products, prices, stock, customers, groups, images, categories and order exports.

**Test Request uses live data.** Before testing, verify the company bound to the key and both directions of the
ABRA connection. Use an isolated test company for the examples. A stage hostname or an incoming test card is not
proof that outgoing orders go to a test database. Even \`GET /admin/products\` and \`GET /price-lists\` can
schedule a background refresh of the shop's products. Their responses do not confirm that refresh succeeded.

## 1. Every call

| Header | Value |
| --- | --- |
| \`x-api-key\` | Your API key. |
| \`idempotency-key\` | Required on every \`POST\`: any text you choose, new for each new request (1 to 200 characters of \`a-z A-Z 0-9 . _ -\`). |
| \`content-type\` | \`application/json\` |

Repeating a \`POST\` with the same \`idempotency-key\` and the same body is safe: it returns the saved result and
writes nothing twice. A changed body needs a new key.
For a timeout, lost response, \`429\`, \`500\` or \`503\`, retry the same body with the same key. The first call may have
committed even if its response never arrived. A new key submits a separate job. Once you have a job ID, poll it
instead of resubmitting. Check individual effects before sending a correction. Customers are repeated this way only
within a few minutes: see "Repeating customers" in section 4.

## 2. First run

1. Send the full catalog in one \`POST /products/batch\` request, then send changes as they occur.
   The answer is \`202\` with a \`jobId\`.
2. \`GET /jobs/{id}\` until \`status\` starts with \`completed\`. A job can read \`indeterminate\` for a few seconds first.
   When the answer has a \`nextCursor\`, more items follow: see "Large results" in section 3.
3. Check the source keys and assigned SKU in \`GET /admin/products\`. A Catalog product can be active without
   a corresponding item for sale in the shop.
4. Send stock with \`POST /inventory/stock/batch\`. Check the sale item separately with \`GET /catalog/products?sku=…\`
   and in the matching storefront. To update a price, send the product again with the same identifiers.

## 3. Reading a result

Each sent item answers with an \`outcome\` (\`accepted\`, \`partial\`, \`not_accepted\`) and one entry per written part:

| \`status\` | Meaning |
| --- | --- |
| \`accepted_change\` | Written, the value changed. |
| \`accepted_no_change\` | OntOS already held this value. |
| \`duplicate\` | Already accepted earlier, for example the product was created by a previous request. |
| \`waiting\`, \`executing\`, \`indeterminate\` | Not settled yet, read the job again. |
| \`conflict\`, \`invalid\`, \`denied\`, \`stale\`, \`unresolved\`, \`ambiguous\` | Refused. \`denied\` also ends a part OntOS is not configured to write; \`unresolved\` and \`ambiguous\` mean OntOS could not tell which record the row names. The job finishes. |
| \`unavailable\` | While the job is running, OntOS is still retrying. In a finished job the retries are over: check the current data before submitting a correction. |
| \`unsupported\` | OntOS cannot write this part yet, the rest of the item still runs. |

**Large results.** A finished job with many items answers them in pages, in the order you sent the rows. The first
\`GET /jobs/{id}\` answers the \`status\` of the whole request and the first page. While more items follow, the answer
has a \`nextCursor\`: read \`GET /jobs/{id}?cursor=\` with it, and go on until an answer has no \`nextCursor\`. Every
page repeats the same \`status\`. A small result comes whole and has no \`nextCursor\`.

- Send the cursor back unchanged. OntOS decides how many items a page has, and that can change.
- A cursor works only for the job it was given for; with another job it answers \`400\`.
- You can read a page again with the same cursor. After \`blocked\` or \`indeterminate\`, start again without a cursor.

**Completion callback.** When OntOS staff set up a callback for your route, OntOS sends one \`POST\` when the whole
request has finished. Answer it with a \`2xx\`. After \`408\`, \`429\`, \`5xx\` or no answer OntOS sends it again a limited
number of times, with the same \`idempotency-key\` header; any other answer ends it.

| Field | Value |
| --- | --- |
| \`contract\` | \`INTERNAL_C14_NOTIFICATION_V1\` |
| \`event\` | \`symmy.import_job.completed\`, or \`symmy.import_job.failed\` when nothing was accepted. |
| \`job.id\` | The \`jobId\` you hold. |
| \`job.status\` | \`completed_all\`, \`completed_partial\` or \`completed_none\`, for the whole request. |
| \`job.items\` | Every item with its \`itemId\` and \`effects\`, when they fit one page of the job read. |
| \`job.itemCounts\` | Instead of \`job.items\` for a larger request: how many items ended \`accepted\`, \`partial\` and \`not_accepted\`. Read the items with \`GET /jobs/{id}\`. |

A part whose owner stayed out of reach until the retries ended is reported as \`unavailable\`. A job that is still
retrying sends no callback.

## 4. Refusals

Every refusal is \`application/problem+json\` with \`title\`, \`status\` and \`detail\`.

| Status | Meaning |
| --- | --- |
| 400 | The body breaks the schema, for example a required field is missing or one product has more than 20 images. The number of rows is never the reason. On \`GET /jobs/{id}\`: the \`cursor\` was not given for this job. |
| 401 | \`x-api-key\` is missing or not valid. |
| 403 | The key has no authority for this operation or selected company. On every route that answers with a job (\`202\`: customers, group customers, products, price lists, price list prices) a refused admission keeps the same \`status\`, \`title\` and \`detail\` and adds \`type: https://ontos.dev/problems/symmy-route-denied\` with the gate in \`reason\`; the item-result routes (groups, stock) answer the generic refusal without it. The gates: \`principal_not_allowed\`, \`route_not_enrolled\`, \`route_operation_not_enrolled\`, \`source_record_not_proven\`, \`request_outside_route\`, \`intake_plan_not_classifiable\`, \`privacy_subject_refused\` or \`privacy_use_refused\`. |
| 409 | An idempotency key conflicts, or the native catalog revision changed. An order refusing an \`erp-import\` or \`erp-state\` report answers its rule in \`code\` and the conflicting values in \`detail\` (see those operations). |
| 422 | A warehouse, unit or requested projection has no supported source mapping. |
| 428 | \`idempotency-key\` is missing. |
| 429 | Too many requests, retry later. |
| 500 | The result may be unknown. If you have a job ID, poll it. Otherwise retry the same body and key. |
| 503 | Temporarily unavailable, retry the same body with the same \`idempotency-key\`; a part of it may already be saved. \`reason: privacy_authority_not_current\` means no current Privacy authorization covers this customer data yet; it needs an operator, not a retry. With a \`retry-after\` header, \`POST /customers/batch\` was refused before admission and nothing was saved: wait that many seconds and repeat. For customers see below. |

### Repeating customers

OntOS orders customer data by when it receives it, so an old body sent hours later overwrites newer values.

- Within a few minutes, repeat \`POST /customers/batch\` with the same body and the same \`idempotency-key\`.
- After a longer interruption, load the current data of every customer in the batch again and send it as a new batch
  with a new key, not the stored old body. Do not skip any customer.
- Before you replace a batch, know its outcome. A \`503\` with \`retry-after\` saved nothing: replace it. After any other
  \`503\`, a \`500\`, a timeout or a lost response the outcome is unknown: read its job, or repeat it with the same key
  when you have no \`jobId\`, then send the new batch.

## 5. Choose the product model

| API | Owner and identifiers |
| --- | --- |
| \`POST /products/batch\`, stock and price lists | Engineered Catalog. ERP identifiers resolve to typed \`productRef\`, \`variantRef\` and \`unitRef\` values. Read them with \`GET /admin/products\`. |
| \`POST /categories/batch\`, \`POST /catalog/products/batch\`, \`POST /catalog/products/update-batch\`, \`POST /products/media\` | Native demo Merchandise, the storefront catalog. Responses contain native \`entityId\` values and \`ownerModuleId: "demo.merchandise"\`. These IDs are not engineered Catalog references. |

New ERP SKUs do not need a manual per-SKU price or stock grant. The enrolled source policy still controls the
company, warehouse, unit and commercial dimensions, without a preseeded SKU allowlist.
Products, prices and stock you send through Symmy appear as ordinary products in OntOS "Produkty" and on the shop,
marked as imported through Symmy. You do not need to send them a second time.

For a shop product already maintained in Merchandise, keep the same ERP and variant IDs and match the exact
variant SKU. The link supplies commercial data (price, stock and sales terms), not the parent name or description.
Do not create a native product per card or regroup previously imported variants. \`POST /catalog/products/batch\`
creates products only. To change an existing native product, look up its parent and all siblings with
\`GET /catalog/products?sku=10905404080030\`, then send one explicit edit per parent to
\`POST /catalog/products/update-batch\`. For products created by the ERP import itself,
send the Czech texts through \`POST /products/batch\`.

For native storefront writes, read the current revision with \`GET /catalog/revision\` or the product lookup first.
Copy its \`revision\` into the write's \`expectedRevision\`, then use the returned \`revision\` for your next write.
Replace the example revision \`0\` with the value you just read.
Create categories before products that name their \`categoryCode\`. Use the product's native \`entityId\` as
\`productId\` when uploading an image. A revision conflict requires a fresh catalog read, not a guessed revision.

## 6. Customers and order exports

\`POST /customers/batch\` imports people or organizations through Party Registry and Commerce Customer Context.
\`POST /customer-groups/{code}/customers/batch\` assigns previously imported ERP \`customerId\` values to one group.
Read imported customer results with \`GET /admin/customers\`; it deliberately remains source-only.
Each imported customer's \`party\` carries its name, contacts and, for an organization, its current company
\`officialIdentifiers\` (\`ICO\`, \`CZ_DIC\`) as Party Registry accepted them; a person's list is always empty.
For OntOS → Abra customer synchronization, use \`GET /admin/customer-export\` with its separately enrolled company export receiver and current native Privacy authority. Shop registration alone does not grant ERP export consent or another legal basis.
**E-mail for electronic documents.** An ABRA firm has two e-mails, and OntOS keeps them as two entries of \`contacts\`:

| ABRA firm field | \`customers[].contacts[]\` in \`POST /customers/batch\` |
| --- | --- |
| \`ResidenceAddress_ID.EMail\` (main e-mail) | \`{ "type": "EMAIL", "value": "…", "preferred": true }\` |
| \`ElectronicAddress_ID.EMail\` ("E-mail pro el. zpracování dokladů") | \`{ "type": "EMAIL", "value": "…", "preferred": false, "usage": "DOCUMENTS" }\` |

Send both entries even when the two addresses are the same. A customer has one \`DOCUMENTS\` e-mail: a new address replaces the
earlier one, and omitting it changes nothing. One entry holds one address: when ABRA holds several separated by \`;\` or
\`,\`, send the first as \`DOCUMENTS\`. Leave out an empty value and one that is not an e-mail address; either answers \`400\`.
Both customer reads return \`usage: "DOCUMENTS"\` on this contact; from \`GET /admin/customer-export\` write it to
\`ElectronicAddress_ID.EMail\`.

A customer whose Party is archived or is no longer a current customer of the company is left out of its page, so a
page can hold fewer than \`limit\` customers; \`count\` still counts it. Page with \`offset += limit\` until \`offset >= count\`.

\`GET /orders\` and \`GET /orders/{id}\` export existing orders of the credential's selected company.
They do not create an invoice, push an order into ABRA, or confirm an ERP import.
After every import attempt, report its result with \`POST /orders/{id}/erp-import\`: the ABRA document number when the
order was imported, or ABRA's reason when it was refused. Staff see the result on the order. Once the company has
any reported order, every exportable order that is not cancelled and has no report is shown as waiting for the ERP, including
orders placed before reporting started: report those too, or staff see them waiting. An order still waiting 30 minutes
after it became exportable (on payment confirmation for cards) is shown as overdue. Send \`rejected\` only for a real ABRA refusal
or a personal pickup without a branch.
An order reported \`imported\` can no longer be edited in OntOS. A \`rejected\` one can; import it again after the edit.

Once an order is imported, report what ABRA holds for it with \`POST /orders/{id}/erp-state\` every time its ABRA
state changes: the order status, the amount ABRA holds as paid, shipments with tracking and the order's documents.
This report is the only way ABRA changes an order in OntOS; \`erp-import\` never changes its status, payment or stock.
A status change reaches the customer exactly like a staff change does, including the order e-mail.
Send the PDF of each document (invoice, deposit invoice, credit note, delivery note) with
\`POST /orders/{id}/erp-documents\` once \`erp-state\` was reported: the customer downloads it on the order and gets it
by e-mail, and staff download it on the order.

Read the order's own snapshots when present: \`contact\` and \`billingAddress\` for billing,
\`deliveryRecipient\` and \`deliveryAddress\` for delivery. \`shipping.method\` is the delivery method.
\`contact.email\` is lower case. Match a returning guest to an ABRA firm case-insensitively by e-mail, or by IČO when
\`billingCompany\` is present.
AKROS checkout records buyer-supplied company details in \`billingCompany\` when provided:
\`name\`, \`ico\` (IČO) and \`dic\` (DIČ) are independently optional strings, not verified identifiers.
Keep leading zeroes. \`note\` is the shopper's own order note from checkout (up to 1000 characters, may span lines);
checkout puts no company data in it. Older orders may have company details only in \`note\`; none is inferred from it.
\`shipTogether\` is the AKROS buyer's complete-delivery instruction: true requires a single delivery, false permits a split.
Do not infer it from \`note\` or add a second shipping fee. Older orders may omit the instruction.
\`payment\` is the storefront payment snapshot when selected: \`method\`, \`label\` and \`priceMinor\` (the actual payment fee,
including any applicable cash-on-delivery surcharge) and \`status\` (\`UNPAID\`, \`PENDING\`, \`PAID\`, \`FAILED\` or \`CANCELLED\`). \`shipping.method\` and
\`payment.method\` are text codes; \`shipping.label\` and \`payment.label\` are their display text frozen when the order
was placed. AKROS offers these carriers and payment methods at checkout (the owner refuses any other pairing with
\`PAYMENT_SHIPPING_MISMATCH\`):

- Carriers: \`PPL\`, \`DPD\` and \`TOPTRANS\` deliver to the address; ABRA orders the pickup from the exported text.
  \`OSOBNI_ODBER\` is personal pickup; \`shipping.pickupBranch\` identifies the selected store (001 Praha, 011 Ostrava, 006 Údlice).
  Zásilkovna (\`ZASILKOVNA\`) is not used and is never offered;
  \`CESKA_POSTA\` and \`ZASILKOVNA\` appear only on older orders and stay readable and exportable.
- \`BANK_TRANSFER_ADVANCE\`: invoice paid to a bank account (bank transfer in advance); with every offered shipping.
- \`CASH_ON_DELIVERY\`: cash on delivery (dobírka); the carrier collects the money when it delivers, so only with
  \`PPL\`, \`DPD\` or \`TOPTRANS\`, never with \`OSOBNI_ODBER\`.
- \`CASH_AT_STORE\`: cash at the store ("hotově na prodejně"); only with \`OSOBNI_ODBER\`.
- \`ONLINE_GATEWAY\`: online card payment through Comgate (the demo hosted gateway where Comgate is not configured);
  with \`PPL\`, \`DPD\` and \`OSOBNI_ODBER\`, never with \`TOPTRANS\`.

Online gateway payments also carry \`provider\` (\`COMGATE\` or \`MOCK_HOSTED\`), \`providerRef\` and \`updatedAt\`.
\`COMGATE\` is the real card payment: only a verified Comgate notify marks it \`PAID\`, and its \`providerRef\` is the
Comgate transaction id. \`MOCK_HOSTED\` is a demo simulation: its \`status\`, \`PAID\` included, is never a payment.
Only confirmed Comgate orders with a transaction id become eligible for a new online order export. Neither pending, failed, cancelled nor simulated payments qualify. Never book \`MOCK_HOSTED\` as paid or settled in ABRA. A storefront without Comgate or the demo
card gateway does not offer \`ONLINE_GATEWAY\` at all.
Only a confirmed online payment becomes \`PAID\` by the shop. Older orders may omit the payment or its status; cash on
delivery, cash at the store and bank transfer are recorded \`UNPAID\` at order placement and are never marked paid by
the shop.
They become \`PAID\` only when you report through \`erp-state\` that ABRA holds the order total as paid; what you
reported is in \`payment.erp\` (\`documentNumber\`, \`paidMinor\`, \`paidAt\`, \`reportedAt\`).
Map ABRA's payment and transport types from \`payment.method\` and \`shipping.method\`, never from a \`label\`: a label is
a display text frozen when the order was placed. Personal pickup (\`OSOBNI_ODBER\`) has one ABRA transport type per
branch: map it from \`shipping.pickupBranch\`, by the table below. An \`OSOBNI_ODBER\` order without \`pickupBranch\`
(an older order) must be reported \`rejected\` with \`erp-import\`, saying that the branch is missing. Never default it
to Praha or any other branch; staff choose the branch in OntOS and you import the order again.
AKROS fills in the ABRA ids still blank:

| \`shipping.method\` | Offered at AKROS checkout | ABRA \`transportationtype_id\` |
| --- | --- | --- |
| \`PPL\` | yes | |
| \`DPD\` | yes | |
| \`TOPTRANS\` | yes (never with \`ONLINE_GATEWAY\`) | |
| \`OSOBNI_ODBER\` | yes (personal pickup at the store) | by \`shipping.pickupBranch\`, next table |
| \`CESKA_POSTA\` | no, older orders only | |
| \`ZASILKOVNA\` | no, never used | |

| \`shipping.pickupBranch\` | Branch | ABRA \`transportationtype_id\` | ABRA code |
| --- | --- | --- | --- |
| \`001\` | Praha 8 – Ďáblice | \`2000000101\` | \`01\` (osobní odběr P8-Ďáblice) |
| \`011\` | Ostrava – Vítkovice | \`2700000101\` | \`oo\` (osobní odběr Ostrava) |
| \`006\` | Údlice | \`9A00000101\` | \`ou\` (osobní odběr Údlice) |
| missing | | none: report the order \`rejected\` | |

| \`payment.method\` | Offered at AKROS checkout | ABRA \`paymenttype_id\` |
| --- | --- | --- |
| \`BANK_TRANSFER_ADVANCE\` | yes (invoice paid to a bank account) | |
| \`CASH_ON_DELIVERY\` | yes (dobírka) | |
| \`CASH_AT_STORE\` | yes (cash at the store, pickup only) | |
| \`ONLINE_GATEWAY\` | yes where Comgate or the demo card gateway is offered (never with \`TOPTRANS\`) | |
\`customerId\` mirrors \`partyId\`; the shared \`storefront-guest\` value does not identify a customer.

**Order identity and retries.** \`id\` (UUID) is the immutable OntOS identity of an order; use it in \`/orders/{id}\`
and \`/orders/{id}/erp-import\`. \`number\` is unique within the company and never reused. Write it to ABRA
\`receivedorders.externalnumber\` (ExternalNumber): it is the deduplication key on the ABRA side.
- \`number\` is text to store and compare whole. It reads \`OBJ-2027-0001\`: the Europe/Prague year of \`createdAt\` and a
  count that starts again each year. Orders placed in the first days of 2027, before this rule, keep their \`OBJ-2026-…\`.
- Before creating a received order, look one up with \`externalnumber eq '<number>'\`. If one exists, create nothing
  and report its document number with \`erp-import\`.
- After a timeout or a lost answer from ABRA, look the order up again before any retry.
- Never deduplicate by content: two orders with the same lines, customer and amounts but a different \`id\` and
  \`number\` are two orders, and both go to ABRA.
- \`clientRequestId\` is the shopper's checkout submission id. OntOS already turns one submission into at most one
  order; staff orders have none. It is information only, not an ERP key.
- The order export does not say whether an order was already reported, so the \`externalnumber\` lookup is the only
  guard against a second document. Repeating the same \`erp-import\` report changes nothing; a different document
  number for an imported order answers \`409\`, so always report what ABRA holds.

**Order lines.** \`lines[].quantity\` is in \`lines[].unit\`, the variant's sales unit when the order was placed
(for example \`ks\`, \`m\` or \`tab\`; a decimal for \`m\`). Older lines may have no \`unit\`; use the store card's main unit for
those. Several ABRA codes share one shop unit (\`set\` is \`sada\`, \`pcs\` is \`ks\`): write the card's own main unit code to ABRA.
- Packs are converted to pieces before the order exists; a pack count is never exported. 2 packs of 1 000 + 3 ks
  arrive as one line of 2 003 ks. Write it in the store card's main unit with \`unitrate\` 1, not as a pack unit.
- \`sku\` is the shop variant code, which for AKROS is the ABRA \`storecards.code\`: find the store card by it.
  \`productId\` and \`variantId\` are OntOS ids, only for the link back.
- Pieces and packs of one variant without a cut come as one line. A metre variant can also appear on further lines,
  one per \`cut\` (\`cutLengthMm\` × \`pieceCount\`); do not merge lines with different \`cut\` values. Such a line's net
  is the material net (\`cut.materialNetMinor\` when present, else the line net less cutting) plus a cutting
  service net (\`cut.cuttingGrossMinor\` − \`cut.cuttingVatMinor\`) at the line's \`vatRate\`; write the cutting as its
  own non-stock row and check the two against the line's \`totalNetMinor\`.
- OntOS checks each line against the variant's order multiple. Send ABRA's \`x_indivisiblequantity\` in
  \`products/batch\` (\`variants[].packaging.orderMultiple\`); until a variant has it, OntOS checks only the minimum
  and pack staff entered. When ABRA refuses a line, report the order \`rejected\` with \`erp-import\`, naming the
  line's \`sku\`.

**No discounts to apply in ABRA.** Keep \`documentdiscount\`, \`dealerdiscount\`, \`rowdiscount\` and quantity discounts
at zero. Never reprice. On \`NET_FIRST\` lines the buyer's fixed \`customerGroupPrice.netMinor\` (when present) replaces
the public quantity schedule. Otherwise use the highest applicable quantity break, else the base price. This selects
the net **before** the individual discount. On eligible cards \`dealerDiscount.baseNetMinor\` records that selected
unit net; \`dealerDiscount.bps\` is the applied firm percentage in hundredths of a percent. Both are audit data.
\`unitPriceMinor\` already includes the discount rounded to haléře. **Use \`totalNetMinor\` as the final row net**:
round quantity × baseNetMinor × (10000 − bps) / 10000 half-up once, not quantity × rounded unit price. For example,
5 × 2.85 CZK less 10% = 12.83 CZK, despite the displayed 2.57 CZK. Cutting, shipping and payment are not discounted.
V ABRA už žádnou slevu neuplatňujte. \`unitPriceMinor\` je po slevě, závazná cena řádku bez DPH je \`totalNetMinor\`.

Each order names the rule of its amounts in \`amountRule\`. \`NET_FIRST\`: \`unitPriceMinor\` is the net unit price and
without a cut or dealer discount \`totalNetMinor\` is quantity × net unit price, rounded once. \`shipping.priceMinor\` is the gross tariff and
\`shipping.netMinor\` the net in it, \`priceMinor\` / (1 + \`vatRate\` / 100) rounded half-up; every order with
shipping carries it. A payment fee is a net at 0 % VAT. VAT is computed once per rate on the sum of every net of the
document at that rate, goods and shipping together, rounded half-up: what ABRA computes for a document with net
prices. \`vatSummary\` is that VAT recap, one row per rate (\`netMinor\`, \`vatMinor\`, \`vatRate\`), ascending by rate;
its rows add up to \`totalNetMinor\`, \`totalVatMinor\` and \`totalMinor\`. The export rows add up to the same total: every
line's \`totalMinor\` (its \`totalNetMinor\` plus its \`totalVatMinor\`) plus the shipping row (\`shipping.netMinor\` plus
\`shipping.vatMinor\`, which is \`shipping.priceMinor\`) plus a payment fee equals \`totalMinor\`. A line's \`totalVatMinor\` is
its share of its rate's \`vatSummary\` VAT, so it can differ by 0,01 from the half-up VAT of the line's own net; do not
recompute row VAT per row. Example: 2 003 × 1,00 + 105 × 2,00 Kč at 21 % with PPL 129 Kč give \`shipping.netMinor\` 10661,
\`vatSummary\` [{ netMinor: 231961, vatMinor: 48712, vatRate: 21 }] and \`totalMinor\` 280673.
\`GROSS_FIRST_STORED\` (gross unit prices) and \`NET_PER_LINE_STORED\` orders were stored before 2026-12-17: their
stored totals are the only amounts and they have no \`vatSummary\`.

**\`amountRule\` → ABRA \`priceswithvat\`.** Breaking change: orders placed from the release that introduced
\`amountRule\` (2026-12-17) are \`NET_FIRST\`, \`pricesIncludeVat\` is \`false\` and \`unitPriceMinor\` is net. Decide per
order from \`amountRule\` (or \`pricesIncludeVat\`), never from a date or a channel.

| \`amountRule\` | ABRA received order |
| --- | --- |
| \`NET_FIRST\` | \`priceswithvat\` = false. One stock row (\`rowtype\` 3) per line: \`quantity\`, \`unitprice\` = \`unitPriceMinor\` / 100 (net) unless discounted (then set the final row net as above), the line's \`vatRate\`. One shipping row (\`rowtype\` 2, quantity 1): \`unitprice\` = \`shipping.netMinor\` / 100, rate \`shipping.vatRate\`. A payment fee row at 0 % VAT only when \`payment.priceMinor\` is not 0. No total rounding. |
| \`NET_PER_LINE_STORED\` | \`priceswithvat\` = false, goods rows as for \`NET_FIRST\`; the stored totals are the only amounts. |
| \`GROSS_FIRST_STORED\` | \`priceswithvat\` = true, \`unitprice\` = \`unitPriceMinor\` / 100 (gross), shipping row at its gross \`shipping.priceMinor\` / 100. |

Before you keep the document, check that ABRA's \`amount\` = \`totalMinor\` / 100, \`amountwithoutvat\` =
\`totalNetMinor\` / 100 and \`vatamount\` = \`totalVatMinor\` / 100. On a difference do not keep the document: report the
order \`rejected\` with both amounts in the reason.

**Order field → ABRA \`receivedorders\`.** What OntOS sends and where it belongs. ABRA ids for payment and transport
types come from AKROS; OntOS never sends an ABRA id.

| Order field | ABRA |
| --- | --- |
| \`number\` | \`externalnumber\` |
| \`createdAt\` (its Europe/Prague date) | \`docdate\` |
| \`billingCompany.name\` / \`ico\` / \`dic\` | firm \`name\` / \`orgidentnumber\` / \`vatidentnumber\`; \`contact.name\` only when there is no company |
| \`contact\`, \`billingAddress\` | firm \`residenceaddress\` |
| \`contact.email\` | for a firm you create, also \`ElectronicAddress_ID.EMail\` ("E-mail pro el. zpracování dokladů"); never overwrite a value an existing firm already has |
| \`deliveryRecipient\`, \`deliveryAddress\` | firm office address with its \`recipient\` |
| \`lines[]\` | stock rows (\`rowtype\` 3), store card by \`code\` = \`sku\`; \`quantity\` / \`unit\` → \`quantity\` / \`qunit\`; \`vatRate\` → \`vatrate\` |
| \`shipping\` | non-stock row (\`rowtype\` 2), text = \`shipping.label\` |
| \`payment.method\` + \`shipping.method\` (pickup: \`shipping.pickupBranch\`) | \`paymenttype_id\` + \`transportationtype_id\`, from the AKROS tables of ABRA ids |
| \`note\` | \`x_zprava_eobchod\` |
| \`totalMinor\` / \`totalNetMinor\` / \`totalVatMinor\` | \`amount\` / \`amountwithoutvat\` / \`vatamount\` |

## 7. Request size and limits

Send the full load in one request per route (one per list for list prices). You do not need to split the rows.
OntOS splits a large products, customers, prices or stock request itself and works on the parts side by side.
You still get one answer for the whole request, with the results in the order you sent the rows: a \`202\` route
returns one \`jobId\`, and \`GET /jobs/{id}\` answers for every row; the other routes list every row in the \`200\`.

A very large request takes longer to accept. OntOS answers within 25 seconds: a request it could not finish accepting
in that time answers \`503\`, and a part of it may already be saved. After a \`503\`, a timeout, a lost response or a
\`500\`, send the same body, rows in the same order, with the same \`idempotency-key\`: nothing is written twice, and
OntOS carries on with the rest. For customers this holds for a few minutes only (section 4).

A key names one request body on its route. The same key with the same body answers the saved result; the same key
with any other body, with more, fewer or different rows, answers \`409\` and nothing of it is imported. This holds on
every \`POST\`, stock and customer groups included, whatever the size of the request. Do not send a key of the form
\`u<number>-<number>-<64 hex characters>\`: OntOS uses that form itself and answers \`400\`.

When OntOS refuses some rows of a large request and accepts the others, the request is still accepted. The refused
rows are in the result at their place, \`not_accepted\`, each with the \`reason\`. When OntOS refuses the request itself and applies no
row, it answers the refusal. While a large job is running, \`GET /jobs/{id}\` gives its status without items;
the items come with the finished job, in pages when there are many (section 3). \`202\` means OntOS holds the request
under \`jobId\`, not that every row was accepted. If a job stays \`queued\` or \`running\` although nothing more happens,
a part of the request could not be saved: send the same body with the same \`idempotency-key\` again.

Jobs also run side by side. Name each product, customer and price once per request, and before you send a newer value
for one of them, wait until the earlier job has completed.

Limits on a single row still apply: a native product has at most 20 image URL references and 1000 variants, a customer
at most 10 contacts, 10 addresses and 20 official identifiers. The schemas below give the length of each text.
OntOS removes whitespace around address lines; a line that is only whitespace answers \`400\`, and so do names, labels,
address lines and customer IDs with a NUL character or an unpaired surrogate. Sending an unchanged contact again
answers \`accepted_no_change\`, even after another contact became preferred.
Source authority, company boundaries, idempotency and rate limits apply too.
Order pages accept \`limit\` from 1 to 100 and a nonnegative \`offset\`.
Core Media validates image signatures and decoded byte limits. A URL reference does not make Shell download remote bytes.

## 8. Outage and recovery

OntOS takes orders whether or not ABRA is reachable. Every connector run does this:

1. Read every page of \`GET /orders?erpImport=pending&limit=100\`: \`offset += limit\` until \`offset >= count\`, and collect
   them all before importing anything. A report moves its order out of \`pending\`, so reporting between pages would
   shift the later pages and skip orders. The list is oldest first (\`createdAt\`, then \`id\`), so an order placed
   during the read lands at the end and no page skips or repeats one. An order read twice is harmless because of step 3.
2. Of the orders returned, skip those whose order \`status\` is \`CANCELLED\` (not the payment status). Every other order gets an
   \`erp-import\` report: \`imported\` with the ABRA document number, or \`rejected\` with ABRA's own reason.
3. Before creating a document, look ABRA \`receivedorders\` up by \`externalnumber\` = the order's \`number\`. If a
   document exists, report its number as \`imported\` and create nothing. This keeps exactly one document per order
   after a recovery.
4. Attempt an order reported \`rejected\`, or not reported at all (ABRA was unreachable), again on every run until it
   is imported. Report each attempt with a new \`idempotency-key\` (the rules are in \`POST /orders/{id}/erp-import\`).
5. Once ABRA is reachable again, send prices and stock changed during the outage as absolute values:
   \`POST /products/batch\` and \`POST /inventory/stock/batch\`. A value OntOS already holds answers \`accepted_no_change\`.

Staff see each order's ERP import state on the order in OntOS.
`;

type Json = typeof Schema.Json.Type;

interface DocumentedRoute {
  readonly description: string;
  readonly requestExamples?: Readonly<Record<string, { readonly summary: string; readonly value: Json }>>;
  readonly responseExample?: Json;
  readonly summary: string;
  readonly tag:
    | 'Customers'
    | typeof customerGroupsTag
    | 'Jobs'
    | 'Orders'
    | 'Products'
    | 'Stock'
    | typeof priceListsTag
    | typeof storefrontTag;
}

/** Every rule by which an order refuses an `erp-import` or `erp-state` report, by its 409 `code`. */
const orderErpConflicts = {
  order_erp_already_imported:
    '`erp-import`: the order is already imported; another document number or `rejected` is refused. `detail` names the imported number.',
  order_erp_cancel_after_shipped:
    '`status: CANCELLED` for an order already `SHIPPED` or `DELIVERED`. `detail` names its status.',
  order_erp_currency_mismatch: '`payment.currencyCode` differs from the order currency. `detail` names both.',
  order_erp_document_id_mismatch:
    '`erpDocument.id` differs from the id the document was first reported with. `detail` names both ids.',
  order_erp_document_mismatch:
    '`erpDocument.number` differs from the document number reported with `erp-import`. `detail` names both numbers.',
  order_erp_documents_limit:
    '`erp-documents`: the order already holds the maximum number of ERP documents; another document is refused.',
  order_erp_not_imported:
    'The order is not reported as imported yet, or its last `erp-import` report is `rejected`. Report the import first.',
  order_erp_observed_at_conflict:
    'The same `observedAt` as the stored report with different content. Send a new `observedAt`.',
  order_erp_order_cancelled: 'The order is cancelled; any other status is refused. `detail` names the reported status.',
  order_erp_paid_amount_decreased:
    '`payment.paidMinor` lower than the amount already reported (a credit note is not accepted). `detail` names both.',
  order_erp_payment_cancelled_order:
    'A payment that would make a cancelled order paid. Settle it in ABRA (refund, credit note). `detail` names the amounts.',
  order_erp_payment_card: '`payment` on a card order: the payment gateway owns it.',
  order_erp_payment_missing:
    '`payment` on an order without a bank transfer, cash on delivery or cash at the store payment.',
  order_erp_payment_unconfirmed:
    '`erp-import`: the gateway has not confirmed the card transaction. Wait until the order is exportable.',
  order_erp_shipping_unconfirmed:
    '`erp-import`: the shipping price is provisional. Wait for the agreed charge before importing.',
  order_erp_state_missing: '`erp-documents`: the order has no ERP state reported yet. Report its `erp-state` first.',
  order_erp_status_backwards: '`status` behind the order status; status never moves back. `detail` names both.',
  order_erp_test_order: 'A status other than `CANCELLED` for a write-verification test order.',
} satisfies Readonly<Record<OrderErpConflictCode, string>>;
const orderErpConflictTable = `| \`code\` | Rule |
| --- | --- |
${Object.entries(orderErpConflicts)
  .map(([code, rule]) => `| \`${code}\` | ${rule} |`)
  .join('\n')}`;
const orderErpConflictIntro = `A refused report answers \`409\` with \`type: https://ontos.dev/problems/order-erp-conflict\`, a stable
\`code\` naming the rule and a one-sentence \`detail\` naming the rule and the conflicting values (no personal data).
Branch on \`code\`, never on \`detail\`. A reused \`idempotency-key\` with another body answers \`409\` with
\`code: action_request_hash_conflict\`.`;

const queuedJob = { jobId: 'bea5c936-20ba-4570-99f4-1207c6472617', status: 'queued' };
const testProductName = 'Šroub s půlkulatou hlavou M6×20';

/** The routes that work on the Akros stage. Every other route stays undocumented. */
export const symmyDocumentedRoutes = {
  adminCustomerExport: {
    description: `Export eligible native customers of the selected company, including completed shop registrations and imports.
Requires the dedicated company customer-export receiver and current PROFILE_EXPORT Privacy authority for the original integration, actual Party, recipient and use. Missing or indeterminate authority is unavailable, not an empty customer list.

Only active profiles, unarchived canonical Parties and a currently valid company CUSTOMER role are eligible. Current effective Privacy Activity category/content-scope coverage selects PERSON_NAME, ORGANIZATION_NAME, EMAIL and PHONE independently before any value query: name-only coverage does not read contacts. Addresses, identifiers and bank data are not included.

Use the stable company + Party \`exportRef\` for identity. \`sourceCorrelation\` is optional and appears only after independent admission to the existing import-source reader for one exact association. Missing source-read rights omit that metadata; missing metadata is not proof that no Abra record exists. Never infer an upstream create from omission or send a native id as an Abra id. Existing source inspection \`GET /admin/customers\` keeps its original IDs and paging.

\`q\`, \`offset\` and \`limit\` apply only after current eligibility and Privacy, with one row per canonical company customer. The response has \`hasMore\`, not a raw candidate count. Guest-order snapshots are not registered customers.`,
    summary: 'Export eligible company customers to the ERP',
    tag: 'Customers',
  },
  adminCustomers: {
    description: `Read customers imported by this source. The response uses the public customer projection, not internal plans.`,
    summary: 'List imported customers',
    tag: 'Customers',
  },
  adminProducts: {
    description: `The products OntOS holds from your requests, with the OntOS references you need for price lists
(\`product.productRef\` and \`variantSources[].variantId\`).

\`q\` matches text in the product name, description or a current variant SKU, ignoring case. One match returns
the whole parent. \`variantSources[].sku\` is the current item code, not the ERP identifier. An absent SKU means
no current loose-item code is assigned to this variant. Never infer one from a source key or a package code.

\`fields\` is a comma-separated selection, for example \`product.name,variantSources\`.`,
    summary: 'List the products that arrived',
    tag: 'Products',
  },
  customerGroupCustomersBatch: {
    description: `Assign any number of customers to the group selected by the path's ERP code.
Each row names an ERP \`customerId\` previously sent through \`POST /customers/batch\`.
This assigns members; it does not replace the whole group or remove members. An unresolved customer is refused for its item.
The answer is \`202\`; read \`GET /jobs/{id}\`.`,
    requestExamples: {
      members: {
        summary: 'Assign an imported customer',
        value: { customers: [{ customerId: exampleCustomerId }] },
      },
    },
    responseExample: queuedJob,
    summary: 'Assign customers to a group',
    tag: customerGroupsTag,
  },
  customerGroupsBatch: {
    description: `Defines customer groups. A group carries no price and no member by itself. All seven fields are required.
Send any number of groups. The answer is \`200\` with one result per group, in the order sent.`,
    requestExamples: {
      group: {
        summary: 'One customer group',
        value: {
          customerGroups: [
            {
              businessCode: 'MO',
              code: 'MALOOBCHOD',
              description: 'Maloobchodní zákazníci AKROS',
              meaningKey: 'akros.retail-customers',
              membershipCriteria: 'Zákazníci, kterým AKROS ERP přiřadil maloobchodní skupinu MO',
              name: 'Maloobchod',
              purpose: 'Maloobchodní ceny a podmínky AKROS řízené z ERP',
            },
          ],
        },
      },
    },
    summary: 'Send customer groups',
    tag: customerGroupsTag,
  },
  customersBatch: {
    description: `Import any number of customers in one request. Use stable ERP \`customerId\` values.
\`kind: "ORGANIZATION"\` requires \`businessName\`; \`kind: "PERSON"\` requires \`firstName\` and \`lastName\`.
Send every ABRA firm. Each \`customerId\` is its own customer: the same name, IČO or DIČ as another firm is not a reason
for refusal and never joins two customers. OntOS staff see such firms as possible duplicates.
OntOS fills a company’s missing registered address and DIČ from public registers without overwriting ABRA values; Symmy need not send anything extra.
An IČO that is not valid (for example \`"0"\` or \`"-"\`) is not stored: the customer is imported and the job reports
\`IdentifierHint\` as an unsupported part. Leave such a value out if you can.
For each \`ORGANIZATION\`, copy ABRA \`vatpayor\` to \`customers[].vatPayer\` as JSON \`true\` or \`false\`. For AKROS, ABRA is
the source of the VAT status. Omit it to keep the current value. The API rejects null, strings and this field on a
\`PERSON\`.
A refused part of a customer may carry \`reasonCode\`, a fixed code of the refusal; show it in your log. To send a refused
customer again after a correction on either side, use a new \`idempotency-key\`: the old key returns the old result.
v1.1: Optional \`customers[].dealerDiscountBps\` is the effective firm discount in hundredths of a percent
(integer 0–9999; 1250 = 12.50%). Send the ABRA dealer discount applicable to a new e-shop order, not a price list,
quantity break or an inactive default. Zero clears the rate; omission removes this profile’s assertion. A signed-in buyer of a company gets the company's rate, every other customer the rate of their own record.
Volitelné \`dealerDiscountBps\` je účinná dealerská sleva firmy v setinách procenta (1250 = 12,50 %).
Nula slevu ruší, vynechání odstraní údaj profilu. Přihlášený nákupčí firmy má slevu své firmy, ostatní zákazníci slevu svého záznamu. Nepřičítejte množstevní slevy ani rozdíl proti běžnému ceníku.
\`customers[].priceGroupCode\`, companies only: the OntOS list code of the firm's ABRA price class. OntOS assigns the
company's purchasing profile to that list and replaces the earlier one; repeating the same code changes nothing and
omission keeps the current list. The company pays the class price less its \`dealerDiscountBps\`; a card with
\`discountsExcluded: true\` keeps the whole class price, and a card without a price on the list keeps the base price.

| ABRA \`firms.price_id\` | Price class | \`priceGroupCode\` |
| --- | --- | --- |
| \`2500000101\` | 0. prodejní cena | \`TRIDA_0\` |
| \`3200000101\` or empty | 1. prodejní cena (base) | \`TRIDA_1\` |
| \`2100000101\` | 2. prodejní cena | \`SYMMY-T26-TRIDA_2\` |
| \`3100000101\` | 3. prodejní cena | \`SYMMY-T26-TRIDA_3\` |

The shop is one: a person whose verified sign-in e-mail equals the \`EMAIL\` contact sent with \`preferred: true\` for exactly
one company buys as that company from the next sign-in, with no step by staff. Send the firm's main ABRA e-mail
(\`firms.electronicaddress_id.email\`) so. The \`DOCUMENTS\` e-mail never opens a company's prices, and neither does an
e-mail two companies share.

Create \`TRIDA_1\` once with \`POST /price-lists/batch-upsert\` and send no prices to it: its companies then pay the base
price. In a full import leave the code out for class 1; send \`TRIDA_1\` when a firm's class changes back to 1.
A code no list answers to imports the customer without it and reports \`PriceHint\` in \`GET /jobs/{id}\`.
Example: class 3 at 1.05 CZK with \`dealerDiscountBps: 4500\` is 0.5775 CZK per piece. The shop shows 0.58 and rounds
once per line: 100 pieces cost 57.75 CZK.
For a new profile correction, keep the same \`customerId\` and send the current profile (including any applicable
\`dealerDiscountBps\`). You can omit unchanged \`contacts\` and \`addresses\`; omission does not delete them.
A later batch that repeats the same active, unmodified address from the same source, including its label and
purposes, returns \`accepted_no_change\` for that address. Adding an address does not overwrite a different one.
This is not a retry of an unknown result: for a retry, keep both the original body and key unchanged.
Personal-data writes require real source-processing authority; the API does not invent consent or a legal basis.
The answer is \`202\`; read \`GET /jobs/{id}\` for item outcomes.`,
    requestExamples: {
      organization: {
        summary: 'One organization identified by the ERP',
        value: {
          customers: [
            {
              businessName: 'AKROS partner',
              contacts: [
                { preferred: true, type: 'EMAIL', value: 'obchod@partner.example' },
                { preferred: false, type: 'EMAIL', usage: 'DOCUMENTS', value: 'fakturace@partner.example' },
              ],
              customerId: exampleCustomerId,
              dealerDiscountBps: 1250,
              kind: 'ORGANIZATION',
              priceGroupCode: 'SYMMY-T26-TRIDA_3',
              vatPayer: true,
            },
          ],
        },
      },
    },
    responseExample: queuedJob,
    summary: 'Import customers',
    tag: 'Customers',
  },
  demoCatalogLookup: {
    description: `Find a storefront product by either \`sku\` (parent or variant, case insensitive) or native \`productId\`.
The selected company's \`products\` array contains up to two matches. An empty array means no match; two means
ambiguous: do not guess a parent. For one match, use its \`id\` and \`updatedAt\` and the response's \`revision\`.
The result includes sibling variants and their native IDs. Archived products and ERP-created \`symmy-\` rows cannot
be edited through the native update route. Keep using \`POST /products/batch\` for the latter.`,
    summary: 'Look up a native product and its variants',
    tag: storefrontTag,
  },
  demoCatalogProducts: {
    description: `Create products in the actual native Merchandise storefront catalog, any number per request.
Read \`GET /catalog/revision\` first and copy \`revision\` into \`expectedRevision\`.
Use the write response's \`revision\` for the next write.
For a new group send \`variants\` with name, attributes, unique SKU and initial net \`priceMinor\` for each variant.
The owner assigns variant ids. Do not recreate products you can already find by SKU.
\`priceMinor\` is an integer in minor currency units. \`categoryCode\` selects an imported ERP category;
\`categoryId\` selects a native category ID. Do not send both. \`images\` holds up to 20 allowed image URL references,
not base64 bytes. Stage accepts \`https://www.akros.cz/data/\` URLs and explicitly configured image hosts;
other hosts are refused. Shell does not fetch these URLs. Upload bytes with \`POST /products/media\`.
The response's native product \`entityId\` is not a Catalog \`productRef\` or \`variantRef\`.
\`name\` and \`slug\` are Czech. Send \`localized.en\` and \`localized.sk\` with the English and Slovak \`name\` where the
ERP holds them; the shop derives each language's \`slug\` unless you send one. A language you leave out shows the Czech
name. Products sent through \`POST /products/batch\` take their English and Slovak names from its \`localized\` entries:
the ERP owns the name of each language it sends, and a later batch without a language leaves that language's stored
name (and its address) unchanged; staff fill only the languages the ERP does not send.`,
    requestExamples: {
      product: {
        summary: 'Create a storefront product at the revision you just read',
        value: {
          expectedRevision: 0,
          products: [
            {
              active: true,
              category: 'Spojovací materiál',
              categoryCode: 'FASTENERS',
              description: 'Šroub dodaný z ERP.',
              lowStockThreshold: 5,
              name: testProductName,
              priceMinor: 12_550,
              published: true,
              sku: 'ERP-M6X20',
              slug: 'erp-m6x20',
              stockTracked: true,
              taxClassificationCode: 'cz.vat.standard',
              unit: 'ks',
              variants: [{ attributes: 'M6', name: 'M6 × 20', priceMinor: 12_550, sku: 'ERP-M6X20-A2' }],
            },
          ],
        },
      },
    },
    summary: 'Create native storefront products',
    tag: storefrontTag,
  },
  demoCatalogRevision: {
    description: `Read the current native Merchandise catalog revision for the credential's selected company.
The answer contains \`tenantId\`, \`legalEntityId\` and \`revision\`.
Copy \`revision\` into \`expectedRevision\` when creating categories, importing storefront products or uploading an image.
This is a read-only revision fence, not the engineered Catalog's product list.`,
    summary: 'Read the current storefront catalog revision',
    tag: storefrontTag,
  },
  demoCatalogUpdates: {
    description: `Edit any number of distinct native parents in order. Copy \`revision\` from \`GET /catalog/products\` to
\`expectedRevision\` and each product's \`updatedAt\` to \`expectedUpdatedAt\`. The product version, not an unrelated
change to the company catalog, decides conflicts. On conflict read again, reconcile and submit a new intent.
Each item commits separately. If a later item fails, earlier changes may already be visible. Retry uncertain outcomes
with the same key and entire unchanged body. Each applied item returns its new \`updatedAt\`.

Send only the fields to change in \`patch\`. The Czech name, short and full descriptions, brand, SEO, visibility,
category, VAT, unit, stock settings and image URLs can be edited. A supplied \`localized\` replaces the en/sk names;
include both to keep both. \`images\` replaces an external URL gallery only, subject to the create host rules.
Use a category ID returned by your category import. Uploaded media is protected.

\`seoTitle\` (at most 200 characters) and \`seoDescription\` (at most 500) replace the stored texts, also ones staff wrote.
An empty text returns the page to the automatic one; a field you leave out keeps the stored text.

\`patch.variants\` edits only the named native variant IDs of this parent. Omitted siblings, SKUs, links, prices and
stock are preserved. Set \`active: false\` to retire a variant from sale. \`patch.addVariants\` appends new variants
with new SKUs and initial prices; the owner assigns IDs. Read the parent again to get them. Never convert a linked
single SKU into a group. Keep sending commercial changes via the ERP products and stock batches.`,
    requestExamples: {
      update: {
        summary: 'Change one parent and one variant, keeping all other variants',
        value: {
          expectedRevision: 471,
          products: [
            {
              expectedUpdatedAt: '2026-12-18T18:00:00.000Z',
              patch: {
                description: 'Šrouby se šestihrannou hlavou.',
                name: 'Šrouby z nerezové oceli',
                shortDescription: 'Nerez A2',
                variants: [{ description: 'Délka 30 mm', id: 'item-14712', name: 'M8 × 30' }],
              },
              productId: 'product-24377',
            },
          ],
        },
      },
    },
    summary: 'Update native products and selected variants',
    tag: storefrontTag,
  },
  demoCategories: {
    description: `Create native Merchandise categories from stable ERP \`code\` values, any number per request.
Read \`GET /catalog/revision\` and copy \`revision\` into \`expectedRevision\` first.
Parents in the same batch must precede their children.
The response returns native category \`entityId\` values and the resulting catalog \`revision\`.
These IDs are not engineered Catalog references.
\`name\` and \`slug\` are Czech. Send \`localized.en\` and \`localized.sk\` with the category's English and Slovak
\`name\` where the ERP holds them; the shop derives each language's \`slug\` from it unless you send one. A language you
leave out shows the Czech name.

\`seoTitle\` (at most 200 characters) and \`seoDescription\` (at most 500) are the Czech title and meta description of
the category page. \`null\` or an empty text returns the page to the automatic one. To change them later, send the same
\`code\`, \`name\` and \`slug\` again with the SEO fields: only the SEO texts you send change, everything else of the
existing category stays. An existing \`code\` sent without them is refused with \`409\`.`,
    requestExamples: {
      category: {
        summary: 'Create a native storefront category at the revision you just read',
        value: {
          categories: [
            {
              code: 'FASTENERS',
              localized: { en: { name: 'Fasteners' } },
              name: 'Spojovací materiál',
              published: true,
              seoDescription: 'Nerezové šrouby, matice, podložky a vruty skladem. Vyberte rozměr a objednejte online.',
              seoTitle: 'Nerezový spojovací materiál',
              slug: 'spojovaci-material',
            },
          ],
          expectedRevision: 0,
        },
      },
    },
    summary: 'Create storefront categories',
    tag: storefrontTag,
  },
  demoMedia: {
    description: `Upload image bytes through Core Media and attach the verified image to a native Merchandise product.
Send its native \`productId\`, the \`revision\` from \`GET /catalog/revision\` as \`expectedRevision\`,
and \`image\` in the schema below.
Use \`image.filename\` and \`image.full.contentBase64\`; \`image.thumbnail\` is optional.
Core Media detects JPEG, PNG or WebP from the bytes. The full rendition is limited to 5 MiB,
the thumbnail to 512 KiB, and declared dimensions to 4096 pixels.
The response contains the new catalog \`revision\` and the stored image reference. This is not an engineered Catalog media reference.`,
    requestExamples: {
      image: {
        summary: 'A PNG image. Replace productId and expectedRevision with your current native values',
        value: {
          expectedRevision: 0,
          image: {
            filename: 'one-pixel.png',
            full: {
              contentBase64:
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=',
              height: 1,
              width: 1,
            },
          },
          productId: 'native-product-id-from-catalog-import',
        },
      },
    },
    summary: 'Upload a storefront product image',
    tag: storefrontTag,
  },
  demoOrder: {
    description: `Read one existing native Merchandise order by its owner ID. The answer contains \`order\`.
An order outside the credential's company is not exposed. A missing order returns \`404\`.
This operation does not change the order or create an invoice.`,
    summary: 'Export one order',
    tag: 'Orders',
  },
  demoOrderErpDocument: {
    description: `Deliver the PDF of one ABRA document of an order, by the order's owner ID \`{id}\`, after its state was
reported with \`erp-state\` (before that the answer is \`409\`).

- \`kind\` (\`DEPOSIT_INVOICE\`, \`INVOICE\`, \`CREDIT_NOTE\` or \`DELIVERY_NOTE\`) and \`number\` name the document, as in
  \`erp-state\` \`documents[]\`. \`issuedAt\`, \`dueAt\`, \`totalMinor\`, \`paidMinor\` and \`variableSymbol\` are optional
  and update the document's metadata; the document is added to the order when \`erp-state\` did not list it.
- \`file\` {\`filename\`, \`contentBase64\`}: the PDF, base64, at most 2 MiB. Only a PDF is accepted, checked by its
  content (\`%PDF-\`); anything else answers \`409\`.

The customer sees the document under „Doklady“ on the order and downloads it there (signed in, or as a guest from the
order confirmation), and receives one e-mail per document with a download link. Staff download it on the order in
OntOS. A later \`erp-state\` keeps the file of every document it lists again.

The answer is \`orderId\`, \`revision\`, \`document\` (\`kind\`, \`number\`, \`file\` with \`filename\`, \`byteSize\`
and \`contentSha256\`) and \`outcome\`: \`applied\`, or \`unchanged\` when the order already holds this very file.
Another file for the same \`kind\` and \`number\` replaces the stored one (a corrected document).
Use a new \`idempotency-key\` per file, for example \`erp-document-<ABRA document id>-<objversion>\`; reuse it only to
retry the same body. An order outside the credential's company answers \`404\`.`,
    requestExamples: {
      invoice: {
        summary: 'Invoice PDF from ABRA',
        value: {
          dueAt: '2027-01-01T00:00:00Z',
          file: {
            contentBase64: 'JVBERi0xLjcKMSAwIG9iaiA8PD4+IGVuZG9iagp0cmFpbGVyIDw8Pj4KJSVFT0YK',
            filename: 'FV-2026-0001.pdf',
          },
          issuedAt: '2026-12-18T09:00:00Z',
          kind: 'INVOICE',
          number: 'FV-2026-0001',
          totalMinor: 65_701,
          variableSymbol: '20260001',
        },
      },
    },
    responseExample: {
      document: {
        file: {
          byteSize: 48,
          contentSha256: '4cd9cee060ad985e44c2c3f6c6427ab82440aafe683a3675a486a843790b6103',
          filename: 'FV-2026-0001.pdf',
        },
        kind: 'INVOICE',
        number: 'FV-2026-0001',
      },
      orderId: '0b7c2a8e-5f0d-4b7a-9a43-6a1e2f3d4c5b',
      outcome: 'applied',
      ownerModuleId: 'demo.merchandise',
      revision: 43,
    },
    summary: 'Deliver the PDF of one ABRA document of an order',
    tag: 'Orders',
  },
  demoOrderErpImport: {
    description: `Report what the ERP did with one exported order, by its owner ID \`{id}\`.

- \`{"outcome": "imported", "documentNumber": "OPP-37/2025"}\`: the ERP saved the order as this document.
- \`{"outcome": "rejected", "reason": "…"}\`: the ERP refused the order; send the ERP's own error text (at most 1 000
  characters). When the refusal concerns a line, the reason names it by its exported \`sku\` and names the ABRA record
  and field where known, for example \`Položka SKU 10799700035025: množství 2 ks není násobkem nedělitelného množství
  10 ks (storeunits.x_indivisiblequantity)\`. Report every failed attempt: the same reason again changes nothing, OntOS
  keeps when the order was first refused.
- Optional \`lines\` on a \`rejected\` report: the refused order lines, at most 50, each with the exported \`sku\` of the line,
  a \`code\` (\`QUANTITY_NOT_MULTIPLE\`, \`UNKNOWN_ITEM\`, \`PRICE_MISMATCH\` or \`OTHER\`) and optional \`detail\`,
  \`orderedQuantity\` and \`requiredMultiple\` as text. Staff see each refused line highlighted in the order with its reason.
  A report without \`lines\` works as before.

Send every report with a new \`idempotency-key\`; reuse a key only to retry the same report after a timeout, lost
response, \`429\`, \`500\` or \`503\`.
After a lost ERP answer, look the order up in the ERP by \`externalnumber\` = the order's \`number\` before importing it
again.

A TOPTRANS estimate is not a shipping charge. The order stays out of the first export until the agreed price is recorded;
an early import report answers \`409\` with \`code: order_erp_shipping_unconfirmed\`.
Before Comgate confirms a card payment, an import report answers \`409\` with \`code: order_erp_payment_unconfirmed\`.
An imported order stays imported: a different document number or a later refusal answers \`409\` with
\`code: order_erp_already_imported\`. An order outside the credential's company answers \`404\`. \`erp-import\`
records only the import: it never changes the order's status, payment or stock. An imported order can no longer be
edited in OntOS; a rejected one can. Report what ABRA holds afterwards, its status, payment, shipments and documents,
with \`POST /orders/{id}/erp-state\`.

${orderErpConflictIntro}`,
    requestExamples: {
      imported: { summary: 'Imported into ABRA', value: { documentNumber: 'OPP-37/2025', outcome: 'imported' } },
      rejected: {
        summary: 'Refused by ABRA',
        value: {
          outcome: 'rejected',
          reason:
            'Položka SKU 10799700035025: množství 2 ks není násobkem nedělitelného množství 10 ks (storeunits.x_indivisiblequantity)',
        },
      },
      rejectedWithLines: {
        summary: 'Refused by ABRA, with the refused line',
        value: {
          lines: [
            {
              code: 'QUANTITY_NOT_MULTIPLE',
              detail: 'objednáno 2 ks, prodává se jen po 10 ks',
              orderedQuantity: '2',
              requiredMultiple: '10',
              sku: '10056200030000',
            },
          ],
          outcome: 'rejected',
          reason:
            'Položka SKU 10056200030000: množství 2 ks není násobkem nedělitelného množství 10 ks (storeunits.x_indivisiblequantity)',
        },
      },
    },
    summary: 'Report the ERP import of one order',
    tag: 'Orders',
  },
  demoOrderErpState: {
    description: `Report what ABRA holds for an order already reported as imported with \`erp-import\`, by its owner ID
\`{id}\`. Send \`erpDocument\` (\`id\`: the ABRA \`receivedorders\` id, \`number\`: the document number reported as
imported) and \`observedAt\` (the UTC moment you read ABRA). Everything else is optional:

- \`status\`: \`CONFIRMED\`, \`PACKING\`, \`SHIPPED\`, \`DELIVERED\` or \`CANCELLED\`. Status only moves forward and
  may skip steps (\`NEW\` → \`SHIPPED\`); a status behind the order's answers \`409\`. \`CANCELLED\` is accepted until
  the order is shipped. Cancellation reverses only stock movements made by OntOS; there is no reservation
  to release for ordinary uncut AKROS storefront lines.
- \`abraStatus\`: the raw ABRA \`X_Status\` text, stored as reported for tracing.
- \`payment\` {\`currencyCode\`, \`paidMinor\`, \`paidAt\`, \`documentNumber\`}: the amount ABRA holds as paid (the
  \`paidamount\` of the deposit invoice or invoice) in the order's currency. Only bank transfer
  (\`BANK_TRANSFER_ADVANCE\`), cash on delivery (\`CASH_ON_DELIVERY\`) and cash at the store (\`CASH_AT_STORE\`) orders
  accept it. The payment becomes
  \`PAID\` once \`paidMinor\` reaches the order total. A lower amount than one already reported, a payment on a
  cancelled order and any payment on a card order answer \`409\`. A document existing is not a payment.
- \`shipments[]\` {\`carrier\`, \`trackingNumber\`, \`trackingUrl\` (https), \`packageState\`, \`shippedAt\`}, at
  most 20, and \`documents[]\` {\`kind\`: \`DEPOSIT_INVOICE\`, \`INVOICE\`, \`CREDIT_NOTE\` or \`DELIVERY_NOTE\`,
  \`number\`, \`issuedAt\`, \`dueAt\`, \`totalMinor\`, \`paidMinor\`, \`variableSymbol\`}, at most 50: when sent they
  replace the stored list (\`[]\` clears it); when left out the stored list stays. The customer sees shipments and
  document numbers, never the ABRA ids or the raw status.

The answer is \`orderId\`, \`revision\`, \`status\`, \`paymentStatus\` (absent for an order without a payment) and
\`outcome\`: \`applied\`; \`unchanged\` when the order already holds this report; \`stale\` when \`observedAt\` is older
than the stored report. Neither \`unchanged\` nor \`stale\` changes anything. The same \`observedAt\` with different
content answers \`409\`.

Use a new \`idempotency-key\` per report, for example \`erp-state-<receivedorders id>-<objversion>\`; reuse it only to
retry the same body. An order outside the credential's company answers \`404\`.

${orderErpConflictIntro}

${orderErpConflictTable}`,
    requestExamples: {
      paid: {
        summary: 'Paid in full in ABRA',
        value: {
          erpDocument: { id: '2A00000101', number: 'OPP-47/2025' },
          observedAt: '2026-12-18T07:30:00Z',
          payment: {
            currencyCode: 'CZK',
            documentNumber: 'ZF-3/2025',
            paidAt: '2026-12-18T07:00:00Z',
            paidMinor: 65_701,
          },
          status: 'CONFIRMED',
        },
      },
      shipped: {
        summary: 'Handed to the carrier',
        value: {
          abraStatus: 'Expedováno',
          erpDocument: { id: '2A00000101', number: 'OPP-47/2025' },
          observedAt: '2026-12-18T08:00:00Z',
          shipments: [
            {
              carrier: 'PPL',
              trackingNumber: '40512345678',
              trackingUrl: 'https://www.ppl.cz/vyhledat-zasilku?shipmentId=40512345678',
            },
          ],
          status: 'SHIPPED',
        },
      },
    },
    responseExample: {
      orderId: '0b7c2a8e-5f0d-4b7a-9a43-6a1e2f3d4c5b',
      outcome: 'applied',
      ownerModuleId: 'demo.merchandise',
      paymentStatus: 'UNPAID',
      revision: 42,
      status: 'SHIPPED',
    },
    summary: 'Report the ABRA state of one imported order',
    tag: 'Orders',
  },
  demoOrders: {
    description: `Read existing native Merchandise orders for the selected company. Page with \`limit\` (1 to 100) and
\`offset\`. The response contains \`orders\`, \`count\`, \`limit\` and \`offset\`. The list is oldest first (\`createdAt\`,
then \`id\`) and \`count\` is the count of the filtered set: read every page, see guide section 8.

Both the list and the detail omit online orders until verified Comgate payment, except for already imported history.
The same eligibility applies to the count and every page. Optional filters, combined with AND:
- \`erpImport\`: \`pending\` (not cancelled and no \`imported\` report: never reported, or last reported \`rejected\`),
  \`rejected\` (last report is a refusal), \`imported\` (has an \`imported\` report), \`none\` (never reported).
- \`status\`: one or more order statuses, comma separated (\`NEW,CONFIRMED,PACKING,SHIPPED,DELIVERED,CANCELLED\`).
- \`excludeStatus\`: \`CANCELLED\`.
- \`updatedSince\`: a UTC ISO timestamp ending in \`Z\`; orders whose order record changed at or after it.

An unknown filter value answers 400 and names the allowed values. Example: \`GET /orders?erpImport=pending&limit=100\`.
Order IDs, lines, customer references, currency and monetary totals come from the owner. A line's \`quantity\` is in its
\`unit\` (packs already converted to pieces) and its \`sku\` is the ERP item number. Prices are final. Optional \`dealerDiscount\` is already applied; use the exported row totals.
This is a read-only export, not invoice creation or an ABRA push.`,
    summary: 'Export orders',
    tag: 'Orders',
  },
  inventoryStockBatch: {
    description: `For AKROS send one absolute physical balance per variant in its sales unit, not a change.

- \`itemKey\`: exactly the variant identifier sent in \`products/batch\`, not the product identifier or the SKU.
- \`locationKey\`: \`AKROS-SKLAD-1\` is the aggregate, not a branch. Sum ABRA \`storesubcards.quantity\` for the
  same card in Praha 001, Ostrava 011 and Údlice 006 only. Recompute the total when any branch changes.
  At 400 + 100 + 0 send one row with \`"500"\`; after one piece arrives in Údlice send \`"501"\`. Separate rows
  for the same key replace balances; they do not add them.
- \`quantity.amount\`: nonnegative decimal text (\`"0"\`, \`"2500"\`, \`"12.5"\`). Do not subtract reservations or open
  shop orders. Use physical quantity, not \`availablequantity\`. Send zero only for a confirmed zero total.
  If a branch read fails, retry the read instead of sending a partial balance.
- Send either \`quantity.unitRef\` for pieces (\`ks\`), as below, or \`quantity.unitCode\` for the ABRA main unit, never both.
  For 12.5 m send \`"quantity": { "amount": "12.5", "unitCode": "m" }\`.
  Send the product with \`unitCode\` first. Wait for its job, then send the absolute balance in the same unit, including zeros.
  For \`ITEM_UNIT_MISMATCH\`, check the card's main unit and resend in that unit. For \`STOCK_UNIT_CHANGE_BLOCKED\`,
  ask OntOS staff to resolve the existing stock commitments before retrying the unit change.
- \`revision\`: digits only, increasing with every new figure for the same \`itemKey\` and \`locationKey\` (for example
  the epoch milliseconds of the ABRA read). A lower revision answers \`stale\`; the same revision with another quantity,
  or a revision that is not digits only, cannot be ordered and is not applied.
- \`businessObservedAt\`: the instant (UTC) the balance was read from ABRA, never a document date or retry time.
  An older observation cannot replace a newer checkpoint. After a stock movement in OntOS, send a fresh ERP
  reading rather than replaying a balance observed before the movement.
- \`sourceReference\`: your reference for tracing.

Rows answered \`stale\`, \`conflict\`, \`unresolved\`, \`ambiguous\` or \`denied\` were not applied.

For ordinary AKROS storefront items, stock is not a sales ceiling. Given minimum 30, step 20 and stock 39,
the first valid order is 40: 39 in stock and 1 on backorder. A confirmed zero permits backordering the whole
quantity; missing stock is unknown. A pack is a separate purchase option, not the order step. Ordinary uncut
shop orders do not reserve or deduct stock. Send the new physical balance when ABRA issues the goods.

The answer is \`200\` with one result per row, in the order sent. Send any number of rows per request.
The source policy provisions stock for new ERP item keys. A row whose product OntOS does not have yet answers
\`unresolved\` with \`ITEM_NOT_PROVISIONED\`; the other rows are applied. Send the product, wait for its job, then
repeat the same request with the same \`idempotency-key\`: only the missing rows are applied. \`503\` means the whole
request must be repeated; an unknown warehouse returns \`422\`.`,
    requestExamples: {
      stock: {
        summary: 'Physical balances for the quantity tiers and order multiple examples',
        value: {
          stock: [
            {
              businessObservedAt: '2026-11-21T19:00:00.000Z',
              itemKey: 'SYMMY-TEST-TIERS-V',
              locationKey: 'AKROS-SKLAD-1',
              quantity: { amount: '5000', unitRef: pieceUnitRef },
              revision: '2',
              sourceReference: 'erp:akros:stock:SYMMY-TEST-TIERS-V:2',
            },
            {
              businessObservedAt: '2026-11-21T19:00:00.000Z',
              itemKey: 'SYMMY-TEST-BY20-V',
              locationKey: 'AKROS-SKLAD-1',
              quantity: { amount: '39', unitRef: pieceUnitRef },
              revision: '2',
              sourceReference: 'erp:akros:stock:SYMMY-TEST-BY20-V:2',
            },
          ],
        },
      },
    },
    summary: 'Send stock',
    tag: 'Stock',
  },
  job: {
    description: `The result of a request that answered \`202\`. One \`jobId\` answers for the whole request, however large:
\`status\` covers all of it and \`items\` follow the order you sent the rows.

\`status\` is \`queued\`, \`running\` or \`blocked\` while the job runs, then \`completed_all\`, \`completed_partial\` or
\`completed_none\`. A job can read \`indeterminate\` for a few seconds before it settles: read it again.

While the job of a large request runs, the answer is its \`status\` without items. A finished job with many items answers
one page of them and a \`nextCursor\`: send it as \`cursor\` to read the next page, until an answer has none.`,
    responseExample: {
      items: [
        {
          effects: [
            {
              effectId: '0b9d3c5e-6a41-4f0e-9c57-2f4f1f6f0a11',
              originalStatus: 'accepted_change',
              owner: catalogModuleId,
              status: 'duplicate',
            },
            {
              effectId: '5c1e7a90-3d82-4b6f-8a14-9e0d7c2b4f22',
              owner: catalogModuleId,
              status: 'accepted_no_change',
            },
            {
              effectId: 'd2f68b17-94c3-4e5a-b7d0-61a8e3f95c33',
              owner: 'commerce.pricing',
              status: 'accepted_change',
            },
          ],
          itemId: '88baf444-3439-4a78-b1b1-e9a09bef4751',
          outcome: 'accepted',
        },
      ],
      jobId: '7fa67c27-4a1f-4798-ba7e-7880ed781657',
      status: 'completed_all',
    },
    summary: 'Read the result of a job',
    tag: 'Jobs',
  },
  priceListPricesBatch: {
    description: `Send one list per request. For AKROS, use the ABRA mapping under \`POST /products/batch\`.
Send every card with a price on that list, then send changes as they occur.

- \`priceGroupRef\`: copy the matching reference from \`GET /price-lists\`, not the list code.
- \`operation\`: always \`DEFINE\`. To change a price, send \`DEFINE\` again with the new amount and a later
  \`effectiveFrom\`. Use the time of the run. A changed amount dated before the current price stays unresolved.
- \`productRef\` and \`variantRef\`: the OntOS references from \`GET /admin/products\`.
- Send one row per card: the price of one main unit (1 piece, 1 metre, 1 sheet). Copy \`commercialScope\` from the
  example and leave out \`unitBasis\`; the card's unit comes from \`unitCode\` in \`POST /products/batch\`. Do not send a
  second price for another unit of the card. Duplicate prices give \`400\`.

\`202\` means received, not applied. Read every page of \`GET /jobs/{id}\` after completion. On \`429\`, \`500\`, \`503\`
or a timeout, retry the same body, including \`effectiveFrom\`, with the same \`idempotency-key\`.

A signed-in shop customer who is assigned the list's price group sees this price as „Vaše cena“. There is one
shop for everybody: send each price once, in the scope of the example. Assign a company with \`priceGroupCode\` in
\`POST /customers/batch\`. A price group is not a customer group.`,
    requestExamples: {
      price: {
        summary: 'A wholesale price for AKROS-10001-V1 (replace effectiveFrom with the time of the run)',
        value: {
          priceGroupRef: wholesalePriceGroupRef,
          prices: [
            {
              amount: '2.25',
              commercialScope: { channelId: 'B2C', marketId: 'e57c614d-3911-5a52-941e-29168b1db5e4' },
              currencyCode: 'CZK',
              effectiveFrom: '2026-12-01T08:00:00.000Z',
              operation: 'DEFINE',
              productRef: {
                moduleId: catalogModuleId,
                resourceId: '7ca0b79d-4dd3-4181-905e-36f80d7a0d10',
                resourceType: 'commerce.catalog.product',
                tenantId,
              },
              variantRef: {
                moduleId: catalogModuleId,
                resourceId: '5bc6a796-01b0-5f65-b700-3e944d29153c',
                resourceType: 'commerce.catalog.variant',
                tenantId,
              },
            },
          ],
        },
      },
    },
    responseExample: queuedJob,
    summary: 'Send the prices of a price list',
    tag: priceListsTag,
  },
  priceLists: {
    description: `The price lists with their \`priceGroupRef\`. With \`priceLimit\` each list also carries its prices.`,
    summary: 'List the price lists',
    tag: priceListsTag,
  },
  priceListsBatchUpsert: {
    description: `Creates a price list: a second set of prices under its own price group (\`priceGroupRef\`). A price
group is not a customer group: customer groups carry no price. Assign a company to a list with \`priceGroupCode\` in
\`POST /customers/batch\`.

\`effectiveFrom\` must be in the future, one or two minutes ahead is enough. A start in the past is refused. A list is
only ever created; it has no end date.

After the job completes, read the list's \`priceGroupRef\` from \`GET /price-lists\`: you need it to send prices.`,
    requestExamples: {
      list: {
        summary: 'A new price list (move effectiveFrom into the future)',
        value: {
          priceLists: [
            {
              businessCode: 'PARTNER',
              code: 'PARTNER',
              description: 'Partnerský ceník AKROS pro smluvní odběratele.',
              effectiveFrom: '2026-12-01T08:00:00.000Z',
              name: 'Partner',
              purpose: 'Partnerské ceny pro smluvní odběratele AKROS.',
            },
          ],
        },
      },
    },
    responseExample: queuedJob,
    summary: 'Create price lists',
    tag: priceListsTag,
  },
  productsBatch: {
    description: `A product has one or more variants. Prices, stock and the item number belong to the variant.

- \`identifier\`: required on every product and every variant; a request without it is refused (\`400\`). Use
  \`erpId\` for the product grouping key and \`variantId\` for the stable variant key. For a new one-card product
  in an isolated ABRA source both can be the \`storecards.id\`. Keep existing bindings unchanged. After a database
  restore, check both source keys and the current SKU in \`GET /admin/products\` before sending prices or stock.
  If an ID now names another card, or the SKU is held by a different variant, stop and reconcile the binding.
  Sending another identifier creates a different record; it does not migrate the old one. Within one request each product
  identifier may appear once, and within one product each variant identifier once; otherwise the request is refused
  (\`400\`).
- \`name\`: required. It is written when the product is created; send the same name on every later request.
- \`localized\`: the texts the shop shows. Send locale \`cs\`. The shop shows only \`localized[cs].description\`: send it
  on every sync, a changed text replaces the shop text, and a \`cs\` entry without \`description\` clears it. The
  top-level \`description\` is never shown in the shop for \`ACTIVE\` products; do not rely on it.
- \`variants[].sku\`: the ERP item number, the trimmed ABRA \`storecards.code\`. It is unique in OntOS, and a replaced
  number can never be used again.
- \`attributes\` and \`media\` are not written to the shop yet and are reported as unsupported parts; do not send them.
  \`attributes\`, \`productType\`, \`brand\`, \`manufacturer\`, \`relationships\` and \`sizes\` are reported as
  unsupported branches (\`AttributeHint\`, \`ClassificationHint\`) in \`GET /jobs/{id}\`; they do not hold back
  activation or prices.
- \`variants[].prices\`: the price before VAT as a decimal text, for example \`"125.50"\`, with \`currencyCode\` \`CZK\`.
  The shop sells in whole haléře: a price with more than 2 decimals (for example \`"0.364"\`) is not rounded, the
  product goes off sale in the shop until an exact price arrives.
- \`variants[].prices[].priceGroupCode\`: the OntOS list code. Send the base price without this field and each
  class price as another entry in the same variant's \`prices\`. An unknown code gives \`PriceHint\` in
  \`GET /jobs/{id}\`; the base price is still written.

For AKROS, use the current validity of ABRA list \`01001\`. Send all prices for every card that has them in one
\`POST /products/batch\` request, then send changes as they occur.

| ABRA definition | Definition ID | OntOS \`priceGroupCode\` |
| --- | --- | --- |
| 0. prodejní cena | \`2500000101\` | \`TRIDA_0\` |
| 1. prodejní cena | \`3200000101\` | Base price: omit the field |
| 2. prodejní cena | \`2100000101\` | \`SYMMY-T26-TRIDA_2\` |
| 3. prodejní cena | \`3100000101\` | \`SYMMY-T26-TRIDA_3\` |

No ABRA source is confirmed for \`VELKOOBCHOD\`. To send class prices separately, use
\`POST /price-lists/prices/batch\` with the corresponding \`priceGroupRef\` instead of the code.

- \`variants[].prices[].minimumQuantity\`: optional decimal text, the quantity from which the price applies; left out
  or \`"1"\` it is the base price. Prices of one price table (the same currency, price group, commercial scope and unit
  basis) that name a minimum above \`1\` are quantity tiers. Such a table must include its base price at \`1\`, use
  distinct \`minimumQuantity\` values, and each tier must be strictly cheaper than the tier below it as the quantity
  grows; otherwise the request is refused (\`400\`) with the reason. A table that names no tier is not checked. The
  tiers of the variant's base price table (no Price Group, the route's default scope and unit basis) take effect in the
  shop: the net unit price of a line is the price of the highest tier whose \`minimumQuantity\` is at most the line's
  quantity, and the base price below the first tier. The break applies to the whole line from its first piece:
  with 1,00 / 0,50 / 0,20 Kč at 1 / 100 / 500, 99 pieces cost
  1,00 Kč each, 100 pieces cost 0,50 Kč each, and 500 pieces cost 0,20 Kč each. A tier outside that base price table,
  or a base price Pricing did not take, is reported as \`PriceHint\` in \`GET /jobs/{id}\`; a tier whose amount is not
  exact haléře (more than two decimals) takes the product off sale instead of being rounded, like the base price. The
  thresholds always come from the ERP, never hard-coded in the shop.
- Only on the two test cards \`UAT-AKROS-A\` and \`UAT-AKROS-B\`, \`storecards.specification\` holds the breaks \`1,100,500\`.
  Match these to net CZK prices by definition code 1, 2 and 3 of the current validity of list \`01001\`, not by row
  order. For these two cards only, send all three as quantity tiers in the base table, not as customer price groups.
- v1.1: \`variants[].packaging.discountsExcluded\`: boolean from ABRA \`storecards.discountsexcluded\`. Only explicit
  \`false\` permits individual discounts. Omission retains the last flag; send it for all cards before sending discounts.
  Před importem slev pošlete u všech karet příznak vyloučení ze slev. Bez potvrzeného \`false\` se sleva neuplatní.
- \`variants[].packaging.minimumQuantity\`: the lower bound in the sales unit, as decimal text. Send it together
  with the step and pack. With a minimum of \`"30"\` and a step of \`"20"\`, the first valid order is 40, then 60.
  A minimum of \`"100"\`, step of \`"1"\` and pack of \`"500"\` allow 100 or 101 individual pieces. Send \`null\` to
  reset the lower bound to one step. A separate minimum without a step uses a step of one sales unit.
- \`variants[].packaging.orderMultiple\`: the ABRA \`storeunits.x_indivisiblequantity\` of the card's main unit, as a
  decimal text in that unit, for example \`"10"\`. Multiples are counted from zero. When there is no separate
  minimum the first multiple is the minimum: 10, 20 or 30 pieces, never 2. Send \`null\` when ABRA holds 0 or
  nothing: the ERP then sets no step, so any quantity from 1 is accepted, decimals too (2.5 m of a metre card), and a
  minimum staff entered stays; a rule the ERP sent earlier is removed. Send it on every sync: while a multiple is in
  force the ERP owns the rule, the value staff entered is replaced and staff see it read-only. Left out, the shop keeps
  what it has. The shop checks the product page, the cart and the order itself, and staff orders are held to the same
  multiple, so ABRA no longer receives a line it refuses as \`není násobkem nedělitelného množství\`.
- \`variants[].packaging.packageQuantity\`: the pieces in one pack, as a decimal text in the card's main unit, for
  example \`"100"\`. The shop then offers whole packs beside loose pieces (2 packs + 3 pieces = 203). It never forces
  a multiple of the pack; only \`orderMultiple\` does. A variant with a pack is ordered in whole steps (of
  \`orderMultiple\`, else of 1), so send no pack for a card sold in fractions (metres). Send \`null\` when ABRA holds
  no pack: a pack the ERP sent earlier is removed, one staff entered stays. While the ERP's pack is in force staff see
  it read-only; left out, the shop keeps what it has.
- \`variants[].packaging.weightGrams\`: the weight of one sales unit in grams, as a decimal text with at most 6 decimals,
  for example \`"7.07"\`. Read \`storeunits.weight\` of the card's main unit: with \`weightunit\` 0 it is grams already,
  with 1 it is kilograms, so multiply by 1000 (\`1.92\` kg is \`"1920"\`). For a card in \`m\` it is the weight of one metre,
  for \`tab\` of one sheet.
- \`variants[].packaging.lengthMm\`: the longest side of one piece in millimetres, as a decimal text, for example
  \`"1000"\`; the shop rounds it up to whole millimetres. Read the e-shop parameter \`dimension_b\` for threaded rods, studs and screws, and \`dimension_c\` for sheets.
  Never send it for cards in \`m\`: there \`dimension_b\` is a side of the profile. OntOS takes an uncut line of 3 m as one
  piece 3 m long, a cut line by its cut length, and never measures coiled ropes and chains.
- \`weightGrams\` and \`lengthMm\` decide whether PPL and DPD are offered, in the cart and again when the order is placed.
  When ABRA holds 0, nothing or the text \`NULL\`, send \`null\`: a value the ERP sent earlier is removed, one staff entered
  stays. Left out, the shop keeps what it has. \`"0"\` is refused (\`400\`). Staff see an ERP value read-only.
- On the isolated UAT-AKROS cards only, read the \`UAT-AKROS-minimumQuantity\` parameter through
  \`eshop_storecard_parameter.x_es_value_id.x_es_value\`. The main unit is \`ks\` at rate 1; the secondary
  \`bal\` unit's \`unitrate\` gives the pack size where present. Never use a warehouse reorder point as the minimum.
- \`variants[].unitCode\`: the ABRA main unit code of the card, exactly as ABRA writes it. The shop takes the variant's
  unit from it. Prices of the variant are per one such unit.

  | ABRA code | Shop unit | Quantity |
  | --- | --- | --- |
  | \`ks\`, \`ks.\`, \`kss\`, \`St.\`, \`st\`, \`pcs\`, \`pc\` | \`ks\` | by the order multiple |
  | \`tab\`, \`tab.\` | \`tab\` (tabule) | whole |
  | \`rol\`, \`role\` | \`rol\` (role) | whole |
  | \`Pal.\` | \`Pal.\` (paleta) | whole |
  | \`m\`, \`bm\` | \`m\` | decimal |
  | \`m2\`, \`m3\`, \`cm\`, \`gr\`, \`kg\` | the same code | decimal |
  | \`l\`, \`bal\`, \`bal.\`, \`pár\`, \`sada\`, \`set\`, \`sad\` | \`l\`, \`bal\`, \`pár\` or \`sada\` | by the order multiple |

  A code outside this list is never guessed: the product reports \`VariantUnitHint\` as an unsupported branch in
  \`GET /jobs/{id}\` and the rest of the product still imports. Left out, the shop keeps the unit it has. While ABRA sends a
  unit, staff see it read-only, and the shop shows it on the product page, in the cart, on the order and in the order
  export (\`lines[].unit\`) in place of a storefront unit staff entered.

- \`seoTitle\` (at most 200 characters) and \`seoDescription\` (at most 500), beside the product's \`name\`: the Czech
  title and meta description of the product page in search engines. A sent text is stored and replaces the one the shop
  has, also one staff wrote. \`null\` or an empty text returns the page to the automatic text made from the name,
  dimensions, material and code. Left out, the shop keeps what it has. About 60 and 155 characters show in full.

**To change** texts, the item number or the price, send the product again with the same identifiers and a new
\`idempotency-key\`.

**\`lifecycle\`** (optional) says whether the product is sold. You may send it on every sync: a value the product
already has changes nothing.

- Left out, or \`DRAFT\`: a new product is created as a hidden draft. It is not listed or sold in the shops. An
  existing product keeps its current state: \`DRAFT\` never turns an active product back into a draft and never takes
  it off sale. Use \`RETIRED\` for that.
- \`ACTIVE\`: a new product is prepared for sale and activated, and the shops sell it once it has a price. The job shows
  the preparation as the \`readiness-*\` parts. For a product that is already active nothing changes: those parts read
  \`accepted_no_change\`, and the price, texts and stock are written as usual.
- \`RETIRED\`: the product is retired. A shop product OntOS created from your import is archived and leaves the
  shops. A shop product that only shares the item number (SKU) with it stays on sale but no longer follows your price
  and stock. Sending \`RETIRED\` again changes nothing (\`accepted_no_change\`).
- \`ACTIVE\` does not bring back a retired product. Its \`readiness-activate\` part reads \`conflict\`, and the parts
  that wait for it, the price among them, read \`unsupported\` (\`missing_context\`). Staff restore a retired product
  in OntOS. After that, send it again.

A product with several variants (each with its own \`variantId\`, item number, prices and Czech \`localized[].name\`,
which the shops show as the variant's name beside its item number) and \`ACTIVE\` goes on sale in the shops with every
priced variant by itself, exactly like a product with one variant. Catalog keeps one active variant per parameter
combination, so \`GET /admin/products\` shows the product and its first variant \`ACTIVE\` and the other variants
\`WORK_IN_PROGRESS\` until OntOS staff give the product a type with a variant parameter.

A variant's \`lifecycle\`: leave it out or send \`WORK_IN_PROGRESS\`. A product's first variant is activated and retired
together with the product. \`ACTIVE\` or \`RETIRED\` on a variant is not written: the item reports it as an
unsupported part and ends \`partial\`.

**Send the full catalog in one request.** One \`jobId\` answers for all of them. In \`GET /jobs/{id}\` one product can
have several \`items\`: the product itself, then its variants, then its prices.

This route writes engineered Catalog products. Its \`categories\` and \`media\` fields do not import native
storefront categories or image bytes. Use \`POST /categories/batch\`, \`POST /catalog/products/batch\`, \`POST /catalog/products/update-batch\` and
\`POST /products/media\` for the native Merchandise storefront catalog.`,
    requestExamples: {
      dimensions: {
        summary: 'A threaded rod sold by the piece and a bar sold by the metre, with weights and a length',
        value: {
          products: [
            {
              identifier: { type: 'erpId', value: 'SYMMY-TEST-ROD' },
              lifecycle: 'ACTIVE',
              name: 'Zkušební závitová tyč M16 × 1000',
              variants: [
                {
                  identifier: { type: 'variantId', value: 'SYMMY-TEST-ROD-V' },
                  packaging: { lengthMm: '1000', weightGrams: '1330' },
                  sku: 'SYMMY-TEST-ROD',
                  unitCode: 'ks',
                },
              ],
            },
            {
              identifier: { type: 'erpId', value: 'SYMMY-TEST-BAR' },
              lifecycle: 'ACTIVE',
              name: 'Zkušební tyč plochá 30 × 8',
              variants: [
                {
                  identifier: { type: 'variantId', value: 'SYMMY-TEST-BAR-V' },
                  packaging: { weightGrams: '1920' },
                  sku: 'SYMMY-TEST-BAR',
                  unitCode: 'm',
                },
              ],
            },
          ],
        },
      },
      newProduct: {
        summary: 'A new product with texts and an item number',
        value: {
          products: [
            {
              identifier: { type: 'erpId', value: 'SYMMY-TEST-0001' },
              localized: [{ description: 'Zkušební produkt odeslaný ze Symmy.', locale: 'cs', name: testProductName }],
              name: testProductName,
              seoDescription: 'Zkušební nerezový šroub M6 × 20. Skladem v e-shopu AKROS.',
              seoTitle: 'Zkušební nerezový šroub M6 × 20',
              variants: [
                {
                  identifier: { type: 'variantId', value: 'SYMMY-TEST-0001-V1' },
                  localized: [{ locale: 'cs', name: testProductName }],
                  sku: 'SYMMY-TEST-M6X20',
                },
              ],
            },
          ],
        },
      },
      orderMultiple: {
        summary: 'Minimum 30, multiples of 20, first order 40, no pack',
        value: {
          products: [
            {
              identifier: { type: 'erpId', value: 'SYMMY-TEST-BY20' },
              lifecycle: 'ACTIVE',
              name: 'Zkušební produkt po 20 ks',
              variants: [
                {
                  identifier: { type: 'variantId', value: 'SYMMY-TEST-BY20-V' },
                  packaging: {
                    discountsExcluded: false,
                    minimumQuantity: '30',
                    orderMultiple: '20',
                    packageQuantity: null,
                  },
                  prices: [{ amount: '1.00', currencyCode: 'CZK' }],
                  sku: 'SYMMY-TEST-BY20',
                  unitCode: 'ks',
                },
              ],
            },
          ],
        },
      },
      priceChange: {
        summary: 'AKROS base price and class prices from ABRA list 01001',
        value: {
          products: [
            {
              identifier: { type: 'erpId', value: 'AKROS-10005' },
              name: 'Kotva ocelová M10×100',
              variants: [
                {
                  identifier: { type: 'variantId', value: 'AKROS-10005-V1' },
                  prices: [
                    { amount: '18.90', currencyCode: 'CZK' },
                    { amount: '20.00', currencyCode: 'CZK', priceGroupCode: 'TRIDA_0' },
                    { amount: '17.50', currencyCode: 'CZK', priceGroupCode: 'SYMMY-T26-TRIDA_2' },
                    { amount: '16.00', currencyCode: 'CZK', priceGroupCode: 'SYMMY-T26-TRIDA_3' },
                  ],
                },
              ],
            },
          ],
        },
      },
      quantityTiers: {
        summary: 'A variant with a base price and two quantity breaks, the thresholds sent by the ERP',
        value: {
          products: [
            {
              identifier: { type: 'erpId', value: 'SYMMY-TEST-TIERS' },
              lifecycle: 'ACTIVE',
              name: 'Zkušební produkt s množstevními cenami',
              variants: [
                {
                  identifier: { type: 'variantId', value: 'SYMMY-TEST-TIERS-V' },
                  packaging: {
                    discountsExcluded: false,
                    minimumQuantity: '1',
                    orderMultiple: '1',
                    packageQuantity: '1000',
                  },
                  prices: [
                    { amount: '1.00', currencyCode: 'CZK', minimumQuantity: '1' },
                    { amount: '0.50', currencyCode: 'CZK', minimumQuantity: '100' },
                    { amount: '0.20', currencyCode: 'CZK', minimumQuantity: '500' },
                  ],
                  sku: 'SYMMY-TEST-TIERS',
                  unitCode: 'ks',
                },
              ],
            },
          ],
        },
      },
      unitOfMeasure: {
        summary: 'A metre card (ABRA main unit "m") sold in decimal metres, with no multiple and no pack',
        value: {
          products: [
            {
              identifier: { type: 'erpId', value: 'SYMMY-TEST-0M' },
              lifecycle: 'ACTIVE',
              name: 'Zkušební kabel na metry',
              variants: [
                {
                  identifier: { type: 'variantId', value: 'SYMMY-TEST-0M-V' },
                  packaging: { orderMultiple: null, packageQuantity: null },
                  prices: [{ amount: '12.50', currencyCode: 'CZK' }],
                  sku: 'SYMMY-TEST-0M',
                  unitCode: 'm',
                },
              ],
            },
          ],
        },
      },
    },
    responseExample: queuedJob,
    summary: 'Send products, texts, item numbers, prices, quantity tiers, order multiples, packs, units and dimensions',
    tag: 'Products',
  },
} satisfies Partial<Readonly<Record<SymmyRouteKey | keyof typeof demoRoutes, DocumentedRoute>>>;

/** The order a sender meets the routes in. */
const documentedOrder = [
  'productsBatch',
  'job',
  'adminProducts',
  'inventoryStockBatch',
  'customersBatch',
  'adminCustomers',
  'adminCustomerExport',
  'customerGroupsBatch',
  'customerGroupCustomersBatch',
  'priceListsBatchUpsert',
  'priceLists',
  'priceListPricesBatch',
  'demoCatalogRevision',
  'demoCategories',
  'demoCatalogProducts',
  'demoCatalogLookup',
  'demoCatalogUpdates',
  'demoMedia',
  'demoOrders',
  'demoOrder',
  'demoOrderErpImport',
  'demoOrderErpState',
  'demoOrderErpDocument',
] as const satisfies readonly (keyof typeof symmyDocumentedRoutes)[];

const tags = [
  { description: 'Products, their texts, item numbers and prices.', name: 'Products' },
  { description: 'The result of every request that answered 202.', name: 'Jobs' },
  { description: 'Absolute physical stock per variant.', name: 'Stock' },
  { description: 'Customer groups of the ERP.', name: 'Customer groups' },
  {
    description: 'Source customer imports and separately authorized native company customer exports.',
    name: 'Customers',
  },
  { description: 'Native Merchandise categories, products and Core Media images.', name: storefrontTag },
  {
    description: "Export of the selected company's native orders and the ERP's report on each import.",
    name: 'Orders',
  },
  { description: 'Price lists and their prices, for example wholesale.', name: priceListsTag },
];

const apiKeySecurity = [{ [apiKeyScheme]: [] }];

const describeOperation = (operation: OpenApi.OpenAPISpecOperation, route: DocumentedRoute, successStatus: number) => ({
  ...operation,
  description: route.description,
  requestBody:
    operation.requestBody === undefined || route.requestExamples === undefined
      ? operation.requestBody
      : {
          ...operation.requestBody,
          content: {
            ...operation.requestBody.content,
            [jsonMediaType]: { ...operation.requestBody.content[jsonMediaType], examples: route.requestExamples },
          },
        },
  responses: Object.fromEntries(
    Object.entries(operation.responses).map(([status, response]) => [
      status,
      status !== String(successStatus) || response.content === undefined || route.responseExample === undefined
        ? response
        : {
            ...response,
            content: {
              ...response.content,
              [jsonMediaType]: {
                ...response.content[jsonMediaType],
                examples: { answer: { value: route.responseExample } },
              },
            },
          },
    ]),
  ),
  security: apiKeySecurity,
  summary: route.summary,
  tags: [route.tag],
});

const describeDocument = (generated: OpenApi.OpenAPISpec) => ({
  ...generated,
  components: {
    ...generated.components,
    securitySchemes: { [apiKeyScheme]: { in: 'header', name: 'x-api-key', type: 'apiKey' } },
  },
  paths: Object.fromEntries(
    documentedOrder.flatMap((key) => {
      const { method, path, successStatus } = routeDefinitions[key];
      const item = generated.paths[path];
      const operation = method === 'GET' ? item?.get : item?.post;
      if (operation === undefined) {
        return [];
      }
      const described = describeOperation(operation, symmyDocumentedRoutes[key], successStatus);
      return [[path, method === 'GET' ? { get: described } : { post: described }]];
    }),
  ),
  security: apiKeySecurity,
  tags,
});

// The handlers' own group, shown instead of hidden: its schemas are the ones the routes decode with.
const SymmyRoutesApi = HttpApi.make('symmyRoutesApi')
  .add(SymmyIngressGroup.annotate(OpenApi.Exclude, false))
  .annotate(OpenApi.Title, 'Symmy → OntOS API (Akros demo)')
  .annotate(OpenApi.Version, '1.1')
  .annotate(OpenApi.Description, guide);

/**
 * The public Symmy API as Symmy's developers read it: the routes that work on the Akros stage, each with a plain
 * description and schema-valid examples. Native writes require the current revision and the caller's own entity IDs.
 */
export const symmyOpenApiDocument = SymmyRoutesApi.pipe(OpenApi.fromApi, describeDocument);

// Scalar renders the document of the API it is given; this API's document is the described one.
const SymmyDocsApi = HttpApi.make('symmyDocsApi').annotate(OpenApi.Transform, () => symmyOpenApiDocument);

const serveOpenApi = Effect.fn('SymmyDocs.serveOpenApi')(function* serveSymmyOpenApi() {
  return yield* Effect.succeed(HttpServerResponse.jsonUnsafe(symmyOpenApiDocument));
});

/** The Scalar page and the OpenAPI document, served under the Symmy mount without a key. */
export const SymmyDocsLive = Layer.mergeAll(
  HttpApiScalar.layer(SymmyDocsApi, {
    path: '/api/symmy/v1/docs',
    scalar: {
      authentication: { preferredSecurityScheme: apiKeyScheme },
      defaultOpenAllTags: true,
      hideModels: true,
      layout: 'modern',
    },
  }),
  HttpRouter.add('GET', '/api/symmy/v1/openapi.json', serveOpenApi),
);
