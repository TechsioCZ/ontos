---
status: accepted
---

# ADR-0035: A price may be shown before a Cart exists

Accepted for [D24 / #1412](https://github.com/TechsioCZ/ontos/issues/1412) and
[#895](https://github.com/TechsioCZ/ontos/issues/895): the user accepted the three recommended answers below. It was reviewed
on 2 December 2026, at the requester's instruction, against its code and by an independent agent review of the whole
branch; no person has reviewed it. It widens [ADR-0034](0034-delegation-for-signed-in-shop-customers.md) and refines
[ADR-0033](0033-commerce-storefront-api-edge.md). Mechanics:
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
  bound to the Tenant, Selling Legal Entity, trusted Storefront and the Principal it was issued to. A signed-in
  customer's rights are never taken from it; the owner reads them again at every verification.
- **No Guest session for a display price.** Public browsing needs no continuity between requests, so the anonymous
  context is a Guest Purchase Context of one request. Its Guest session and evidence references are that context's own;
  they link no visit to another and are never given to the browser.
- **Two steps for a customer.** The Market and currency are decided as the storefront workload; the customer's own
  context is issued from that reference with this owner's facts alone, so no new customer relay starts at Customer
  Context.
- **Pricing may relay a signed-in customer** under ADR-0034, over exactly `pricing` to `commerce-customer-context`,
  `catalog` and `commerce-market-catalog`. Each is dormant until the Tenant's `delegation-revalidate` grant for that
  destination that names Pricing (`sourceAudience: "pricing"`). A grant that names no source never admits Pricing, and
  Pricing's grant admits no other source: the user approved this relay only if it stays off until reviewed.
- **A customer asks Pricing under Pricing's own portal role**, holding `commerce.pricing.decision.read` and nothing
  else, assigned with the Retail Portal binding or the Counterparty Access grant.

## Consequences and residual risk

- **Revocation.** Revoking a binding or grant ends a customer's context at its next use. An anonymous context cannot be
  withdrawn by itself: it ends with its five minutes, with the storefront's credential, or with rotation of the key,
  which ends every context. It grants nothing beyond what anonymous browsing may see.
- **Only Pricing's opt-in names its source.** The other pairs of ADR-0034 stay opted in per destination: such a grant
  admits every reviewed source of that destination except Pricing.
- **What a relayed customer can reach.** Delegation is addressed to a module, so besides the price decision's own reads
  a compromised Pricing could ask, for a customer it is serving: in Catalog the selection evidence and Variant snapshot
  reads; in Market Catalog the current catalog read; in Customer Context the proposal basis operations, which bind every
  basis to its buyer, and the Price Group resolution, which refuses a relayed customer any profile but their own. The
  lists are pinned by a test in each destination module.
- **The currency of a decision is not re-verified.** Purchase Context verification carries no currency, so Customer
  Context cannot see that Pricing was asked about the currency it resolved. The edge takes it from the issued context; a
  signed-in customer calling Pricing directly could ask about another currency Pricing supports.
- **Direct calls.** A customer assertion names no channel actor, so a signed-in customer with a live session could ask
  Pricing about any exact selection through their own verified context, not only what a storefront shows.
- **Not priced.** A customer with an assigned Price Group: resolving it needs Price Group Catalog on a second hop, which
  ADR-0034 refuses, and Pricing refuses a Counterparty with an assigned group for lack of Party discount evidence. The
  answer is unavailable, never a general price.
- **Catalog states a lease.** A Catalog meaning with no scheduled end is stated valid for 5 to 10 minutes, on a fixed
  five-minute grid, so that Pricing can hold a Current decision for a plain Variant. The lease applies to every read of
  Catalog's Pricing-purpose equivalence, not only the display price; Pricing's owner final fence still replays Catalog
  before a decision is published, but anything that trusts the stated end alone is not protected. Limit the lease to a
  display-only request before a Cart or Quotation uses this read.
- **The final fence names owners by a digest.** Pricing's replay to its owners sends a digest of the candidate
  reference as the correlation, because the reference is longer than the 200 characters a correlation may have.
- Customer Context needs one more required secret. Without it no context is issued or verified.

## Considered options

1. **A stored context with a revoke flag.** Rejected for display: it writes a row per page view and adds a state
   change, an Action and a table for a context that lives five minutes and commits nothing.
2. **A Guest session with its own lifecycle.** Rejected: the domain requires one only where a capability needs
   continuity, and showing a price does not.
3. **Let Customer Context relay the customer to Market Catalog and Pricing.** Rejected: two more customer pairs for
   facts that depend on no customer.
4. **Let the edge ask Pricing as the storefront for a signed-in customer.** Rejected: an application identity never
   stands in for a customer.
