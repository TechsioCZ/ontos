---
status: accepted
---

# ADR-0036: A price may be shown before a Cart exists

> **Status, 3 December 2026.** `accepted`: approved by the user as Product Owner on 3 December 2026 (chat instruction in the implementing session: "ADR-0036 approve"). The display price is display-only and is not an owner-verified Guest; the owner-backed Guest reader (#895, #1419) remains outside D24.

Proposed for [D24 / #1412](https://github.com/TechsioCZ/ontos/issues/1412) and
[#895](https://github.com/TechsioCZ/ontos/issues/895). The display price is the requester's decision of
2 December 2026 (the user, in chat, not on GitHub): an anonymous visitor keeps seeing the price together with the
product, because browsing a shop without prices makes no sense. The chat does not say the requester decided it as
the Product Owner for this item, so **no Product Owner approval is on record** and the ADR stays proposed. The
Product Owner's own blocks on #895 and #1422 allow an anonymous technical Guest session but forbid a synthetic,
owner-unverified one passed off as owner proof, and nothing here may claim an owner verified something the owner did
not. The mechanism below is display-only and is **not an owner-verified Guest**; no owner-backed Guest reader exists.
An agent reviewed this ADR against its code on 2 December 2026; no person has reviewed it. It widens
[ADR-0035](0035-delegation-for-signed-in-shop-customers.md) (accepted on 3 December 2026; the residual risks of
the Pricing relay stay open) and refines [ADR-0034](0034-commerce-storefront-api-edge.md). Mechanics:
[Commerce Storefront API](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#price).

## Context

Pricing decides a price only for an owner-verified Commerce Purchasing Context with a resolved Purchase Currency. Both
were available only inside purchase preparation, which starts from a Cart. A storefront has to show a price while a
visitor browses, before any Cart, and Cart, checkout and Order adoption of this path are not built.

## Decision

- **Display only.** A price may be shown before a Cart exists. It is no Quotation, reserves nothing, commits nothing and
  is never an input to an Order.
- **Customer Context issues the context.** It decides the Market and the Purchase Currency without a Cart (Explicit
  Choice, else the one policy default, supported by Pricing), and issues a context that is valid for five minutes.
- **Nothing is stored.** The context reference is the owner's record: its facts, authenticated with a deployment key and
  bound to the Tenant, Selling Legal Entity and trusted Storefront (sealed into it), and to the Market and Channel (checked
  against the request at every verification). It holds the Purchase Currency and how it was decided, and it lives five
  minutes. It is bound to no Product or quantity (one context serves a whole listing before its Products are known, and
  Pricing's verification request has no field for one) and to no visitor (an anonymous visitor has no identity to bind).
  A signed-in customer's rights are never taken from it; the owner reads them again at every verification.
- **Display-only, not a Guest session.** Public browsing needs no continuity between requests, so the anonymous context is
  a display context of one request. It is not a Guest session and not owner evidence: the fields Pricing's contract
  names `guestSessionRef`, `guestEvidenceRef` and the authority references, the access, commercial-settings and
  currency decisions, and the verification reference carry `ccc:display-only:…` values that say so and name no owner
  record. Their field names stay because Pricing's contract owns them. The references link no visit to another and
  are never given to the browser.
- **Two steps for a customer.** The Market and a provisional currency are decided as the storefront workload, for no
  customer; the customer's own context is issued from that reference with this owner's facts alone, so no new
  customer relay starts at Customer Context. The customer's context decides the Purchase Currency again for their
  own Purchasing Subject, from the Current policy and the Pricing support sealed in the storefront reference, and is
  refused when the currency is no longer allowed for them.
- **Pricing may relay a signed-in customer** under ADR-0035, over the fixed pairs `pricing` to `commerce-customer-context`,
  `catalog`, `commerce-market-catalog` and, when installed, `promotion` (see the
  [19 December 2026 amendment of ADR-0035](0035-delegation-for-signed-in-shop-customers.md#amendment-19-december-2026-pricing-to-promotion)). Each is dormant until the Tenant's `delegation-revalidate` grant for that
  destination that names Pricing (`sourceAudience: "pricing"`). A grant that names no source never admits Pricing, and
  Pricing's grant admits no other source: the user approved this relay only if it stays off until reviewed.
- **A customer asks Pricing under Pricing's own portal role**, holding `commerce.pricing.decision.read` and nothing
  else, assigned with the Retail Portal binding or the Counterparty Access grant.

## Consequences and residual risk

- **Revocation.** Revoking a binding or grant ends a customer's context at its next use. An anonymous context cannot be
  withdrawn by itself: it ends with its five minutes, with the storefront's credential, or with rotation of the key,
  which ends every context. It grants nothing beyond what anonymous browsing may see.
- **Every opt-in names its source.** Since the 8 December 2026 amendment of ADR-0035, each grant names one Tenant,
  source and destination. An unnamed grant admits no relay. The Pricing → Promotion pair remains dormant until
  the explicit security release conditions in ADR-0035 are met.
- **What a relayed customer can reach.** Delegation is addressed to a module, so besides the price decision's own reads
  a compromised Pricing could ask, for a customer it is serving: in Catalog the selection evidence and Variant snapshot
  reads; in Market Catalog the current catalog read; in Customer Context the proposal basis operations, which bind every
  basis to its buyer, and the Price Group resolution, which refuses a relayed customer any profile but their own. The
  lists are pinned by a test in each destination module. In Promotion the Current proof Read uses `identity`; the
  issue Action uses `rights` and is not authorized by the display role. The residual subject-binding risk and
  release gate are recorded in ADR-0035.
- **The currency of a decision is verified only when issued.** Purchase Context verification carries no currency, so
  Customer Context cannot see that Pricing was asked about the currency it resolved. The edge takes it from the issued
  context; a signed-in customer calling Pricing directly could ask about another currency Pricing supports. Today the
  Current Purchase Currency policy is decided per seller, Channel, Market and Storefront and ignores the subject, so
  deciding it again for a customer can differ only when that policy changes within the five minutes or becomes
  subject-specific.
- **Direct calls.** A customer assertion names no channel actor, so a signed-in customer with a live session could ask
  Pricing about any exact selection through their own verified context, not only what a storefront shows.
- **Not priced.** A customer with an assigned Price Group: resolving it needs Price Group Catalog on a second hop, which
  ADR-0035 refuses, and Pricing refuses a Counterparty with an assigned group for lack of Party discount evidence. The
  answer is unavailable, never a general price.
- **Catalog states a lease (a deliberate rule for every consumer).** A Catalog meaning with no scheduled end is
  stated valid for 5 to 10 minutes, on a fixed five-minute grid, so that Pricing can hold a Current decision for a
  plain Variant. The user decided on 2 December 2026 to keep it and to record it in Catalog's owner contract
  ([Catalog's validity lease](../../app/docs/architecture/COMMERCE_STOREFRONT_API.md#catalogs-validity-lease),
  where that contract records it). It applies to every read of Catalog's Pricing-purpose equivalence by every consumer, not only the display price, and
  it is not limited to a display-only request. Pricing's owner final fence still replays Catalog before a decision is
  published; anything that trusts the stated end alone is not protected. It changes what Catalog asserts, so **the
  Catalog owner must review it before release**; until then it is a proposed rule, not an accepted Catalog
  behaviour. A later display-only flag through Pricing's decision request, the Catalog read and their contracts
  would narrow it before a Cart or Quotation uses this read.
- **The final fence names owners by a digest.** Pricing's replay to its owners sends a digest of the candidate
  reference as the correlation, because the reference is longer than the 200 characters a correlation may have.
- Customer Context needs one more required secret. Without it no context is issued or verified.

## What an owner-backed reader replaces

The anonymous display context is the authority for a display price alone. The reader #895 and #1419 ask for (Profile,
Guest and Party evidence that an owner verifies, which production does not have: `pricingPurchaseContextOwnerAuthorityUnavailableLive`
stays installed and every other reference is unavailable) must replace it before anything but a display price relies on a
Guest. It then replaces the `ccc:display-only:…` references with the owner's own Guest session and evidence, makes the
owner reject foreign, stale or unavailable evidence, and retires the stateless issuer for anonymous requests. Until then
the Guest-evidence scenarios stay BLOCKED, a Cart or Quotation never uses this context, and the production wiring
preflight reports the owner-backed Guest reader as BLOCKED.

## Note of 10 December 2026: Guest session

Historical addition decided by the implementing agent under owner delegation (#1803). Customer Context can issue a
recorded Guest session; a storefront can present an existing reference on price and availability. The separate public
issuance route was removed in #2280; see [ADR-0037](0037-storefront-api-is-rest-defined-by-effect-httpapi.md#amendment-19-december-2026-guest-continuity-and-purchase-operations).
For the first Cart operation, OntOS obtains or verifies continuity internally through Customer Context, without a
preliminary storefront request. This is the accepted one-operation boundary from ADR-0041 and #1931/#2171. Such
a request is no longer display-only about its Guest: the context seals the session, Customer Context reads it again at
every verification and states its own session and evidence references with the record's revision. The price stays a
display price: no Quotation, no reservation, no Order input. A request without a session keeps the
`ccc:display-only:…` context described above, so the stateless issuer stays. No Profile or Party evidence is added, and
the production wiring preflight, which probes other references, is unchanged and still reports the owner-backed Guest
reader as BLOCKED.

## Considered options

1. **A stored context with a revoke flag.** Rejected for display: it writes a row per page view and adds a state
   change, an Action and a table for a context that lives five minutes and commits nothing.
2. **A Guest session with its own lifecycle.** Rejected for a display price: the domain requires one only where a
   capability needs continuity, and showing a price does not. An owner-backed one is what a later reader provides.
3. **Let Customer Context relay the customer to Market Catalog and Pricing.** Rejected: two more customer pairs for
   facts that depend on no customer.
4. **Let the edge ask Pricing as the storefront for a signed-in customer.** Rejected: an application identity never
   stands in for a customer.

## Proposed amendment: a tax-inclusive public price without a context (D27, #1722, #1730, #1731)

Status: **proposed**. No person has approved or reviewed it; the decision above is unchanged.

A public feed has no visitor, so it cannot use a display context. It states the VAT-inclusive price anybody pays for one
exact offer, and the amounts stay with their owners:

- **Catalog** states the tax category of a Variant (`commerce.catalog.api.catalog-tax-category`).
- **Pricing** states what it charges everybody before Tax (`commerce.pricing.api.public-offer-price`): no Purchasing
  Context, Guest, Profile or Price Group, no contractual discount and no promotion. It is a second statement next to the
  price decision, never a substitute: it is no Quotation and no input to an Order.
- **Tax** states the gross amount (`commerce.tax.api.public-gross-price`) of an ordinary Czech domestic sale now. It
  derives the classification itself from the category the caller read; it is not a Tax Decision about a purchase.

Each Read admits Channel Publication's enrolled `owner-reads` worker, a person's session with the right and a call the
storefront edge relays. An amount an owner cannot establish is not stated.

A reduced price is stated only for a reduction the merchant declares. These are working defaults the product owner can
change; the legal reading of the 30-day reference price rule is **not verified**.

- The declaration is an explicit governed Pricing Action (`commerce.pricing.manage-price-reduction`) on one Price
  Revision, with a start not before that Revision applies and an optional end. A lower price alone is no reduction, so a
  correction is no discount. A new Price Revision ends the statement; a declaration can be withdrawn. The period starts
  no earlier than the price was recorded, so a backdated price is not reduced before anybody could pay it, ends no later
  than the price does, and the reduction is stated only while everything charged since its start equals the current
  amount.
- The reference price is the lowest amount with Tax charged to everybody for the same whole offer quantity in the 30 days
  before the start. Pricing states what was charged, as recorded at each instant, so a later correction does not rewrite
  the past. Tax computes each past instant under the seller's regime and the Tax Rules effective then, and Catalog states
  since when the tax category holds.
- Where the recorded price history, the tax category, the VAT regime or a Tax Rule does not cover all 30 days, a VAT
  regime, rule, correction or rule end that decides a past instant was recorded after that instant, or the reference is
  not higher than the current price, no reduction is stated and the current price stays stated.

The storefront's public price read may state the same amount as `taxInclusive` beside its price before Tax, only when
the price Pricing publishes to everybody equals the decision it shows. The field is additive; the display decision above,
its amount and its outcomes are unchanged.

Residual risk: Tax cannot verify that the category it is given is what the Catalog states; both admitted callers read it
from the Catalog in the same request. Pricing and Tax publish no change events, so a published amount can be stale until
the next build or the owner's stated boundary.
