# Storefront Display Price and availability (D25 C5, #2232)

How a Storefront Application shows the **Display Price** and the **availability** of one exact purchase of a Variant, read from
the merged Storefront REST API (D24) and nothing else. Pricing stays the authority: this consumer renders what the API says
and computes nothing. The business rules are those of #2232 (it supersedes the pre-merge part of #896); the contract is
[`price.ts`](../../packages/commerce-storefront-api-contracts/src/price.ts),
[`products.ts`](../../packages/commerce-storefront-api-contracts/src/products.ts) and
[`retail-product-price.ts`](../../packages/commerce-storefront-api-contracts/src/retail-product-price.ts); the reference
consumer is `@app/storefront-foundation/render` plus `apps/storefront-reference/src/storefront`.

## What is asked, and when

| Step | Read                                                                                    | Rule                                                                                                                  |
| ---- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 1    | `GET /products/{productId}` (`locale`, `marketId`)                                      | The Variants and each Variant's `unitId` are verified here. The detail has no price and no availability.              |
| 2    | `GET /products/{productId}/variants/{variantId}/price` (`locale`, `quantity`, `unitId`) | Public Display Price of a Guest. Never carries a customer session.                                                    |
| 2'   | `GET /retail-profiles/{profileId}/products/{productId}/variants/{variantId}/price`      | The signed-in customer's own price: same query, `Ontos-Customer-Session`. Used **instead of** step 2, never after it. |
| 3    | `GET /products/{productId}/variants/{variantId}/availability`                           | Separate read, informational, reserves nothing. Public, never carries a session.                                      |

Steps 2 and 3 are made only for **an exact Variant the Product lists that has a `unitId`**. A Product with `variants: []`, a
link to a Variant that is not listed, a Variant without a unit and a visitor who named no Variant make **no** price and no
availability request, and no substitute Variant is chosen. The quantity is an exact positive decimal string (at most 18
integer and 9 fraction digits); anything else asks nothing. The reference page is rendered for quantity `1`. With scripts
a visitor steps to another whole quantity, which the purchase ask names in the `storefront-quantity` request header: no
page address carries a quantity, and a page request is always for one.

Every read is made by the server with the deployment's own credentials, `Ontos-Channel: B2C` and the Market the request
resolved (both `marketId` and `sellingLegalEntityId`, never a host or language fallback). The browser's `Origin` is never
forwarded, no token or secret reaches a browser, and every answer is `no-store`.

## The view model

`readPurchaseFacts(ask)` returns `RenderPurchaseFacts`; the page, the first HTML, the hydrated state and the in-place answer
are all this one value.

```ts
type RenderPriceFact =
  | { kind: 'PRICED'; amount: string; currencyCode: string } // the TOTAL for `quantity`, before Tax, as the owner wrote it
  | { kind: 'NO_PRICE' | 'INDETERMINATE' | 'STALE' | 'CONFIGURATION_ERROR' | 'CONFLICT' } // no amount
  | { kind: 'NOT_READ'; reason: 'OUTAGE' | 'RATE_LIMITED' | 'REFUSED' | 'SESSION_REFUSED' }; // the read failed

type RenderAvailabilityFact =
  | { kind: 'AVAILABLE' | 'INDETERMINATE' | 'UNAVAILABLE' }
  | { kind: 'NOT_READ'; reason: 'OUTAGE' | 'RATE_LIMITED' | 'REFUSED' | 'SESSION_REFUSED' };
```

- Only `PRICED` has an amount. It is shown as "total for N units before Tax": nothing is divided, multiplied, rounded or
  converted, and there is no unit price, Tax, FX or Quotation.
- The page writes the amount in the language's own money format with **every fraction digit the owner wrote** (`amountOf`):
  the currency's minor unit only adds zeros (`0.125 EUR` is `0,125 €`, `120 CZK` is `120,00 Kč`). The decimal string itself
  is given to `Intl.NumberFormat`, never a number made of it. A runtime that cannot write it digit for digit shows the
  owner's string and currency code instead.
- The five outcomes without an amount are never a zero, an older price or another price group's price.
- A problem (RFC 9457), a transport failure, an answer off the contract, a refusal and an answer for another Variant,
  quantity or unit are `NOT_READ`. A failed read is **never** `NO_PRICE`, and never an unavailable stock.
- `INDETERMINATE` availability is neither in stock nor out of stock; production answers it until #874 delivers evidence.
  The page says it is not certain and that nothing is reserved.
- The price and the availability fail apart: one that cannot be read does not hide the other.
- In the markup a price that could not be read is `data-state="not-read"`; an outcome without an amount is the price
  block's `data-state="on-request"`.
- A page that has spent its call budget is a 503, never a page missing a price (see `page-call-budget.ts`).

## Scope, Retail and late answers

`facts.scope` (`purchaseScopeOf`) is an opaque token of the audience, the Market (`marketId`, `sellingLegalEntityId`) and,
for a signed-in customer, the Retail profile the answer was read for. It is a SHA-256 digest (the `Digest` service), so the
page names none of those ids; it is only compared, never parsed, and it is no secret and no permission. The browser keeps
the page's own scope and asks every answer of the Variant, quantity, unit **and scope** it asked for (`receive`); an answer
for another Variant, quantity, unit, Market, audience or Retail customer, and every answer but the latest, is dropped. There is no price cache: not in the server, not in the browser state, not in HTML, JSON-LD or hydration
(`no-store`, no validators).

A visitor with a session (`ask.customerSession`) is read with the **Retail price only** (`RetailPriceReads`, with
`retailProfileId`). A refused session, a refusal, a failure, no profile and no Retail owner wired are each `NOT_READ` with no
amount; the public read is not asked in their place, and a Guest is never read with a session. There is no login UI. The
reference application does not read a session on its pages yet (signed-in browse is not approved), so every page it serves
is a Guest's.

## Example

```ts
import { readPurchaseFacts } from '@app/storefront-foundation/render';

// 3 pieces, owner answers PRICED 120 CZK before Tax
const facts =
  yield *
  readPurchaseFacts({
    context, // the request's own context, with its Market
    productRef,
    quantity: '3',
    unitId,
    variantRef,
  });
// Option.some({
//   availability: { kind: 'INDETERMINATE' },
//   price: { amount: '120', currencyCode: 'CZK', kind: 'PRICED' },
//   quantity: '3',
//   scope: '<opaque token of this audience and Market>',
//   unitId, variantId,
// })
```

A page shows "120,00 Kč · Celkem bez daně · za 3 ks": the total for the 3 pieces, with the quantity as asked. Anything
else the owner can say has its own words in `locales/<language>/storefront.json` (`product.price`, `product.availability`).

## Tests

| Concern                                                        | Test                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Six outcomes, failure classes, Retail denial, scope            | `packages/storefront-foundation/tests/unit/render-purchase-facts.test.ts` |
| The same through the real client and a scripted wire, two apps | `.../render-purchase-wire.test.ts`                                        |
| Selection state, late answers, no ask without Variant or unit  | `.../render-view.test.ts`                                                 |
| Every fraction digit of an amount, no float                    | `apps/storefront-reference/tests/unit/amount.test.ts`                     |
| Page builder: no read, Retail page, no Offer                   | `.../render-page-builder.test.ts`                                         |
| Words, 120 CZK for 3 pcs, INDETERMINATE, no Offer in the head  | `apps/storefront-reference/tests/unit/storefront-purchase.test.ts`        |
| Call budget of the price and availability reads                | `apps/storefront-reference/tests/unit/page-call-budget.test.ts`           |

These are consumer tests over scripted owners. They are not composed evidence: that is #1577 (E1).
