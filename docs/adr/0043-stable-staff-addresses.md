---
status: accepted
---

# ADR-0043: Staff bookmarks name destinations, not modules or menu groups

Moving Products from Operations to E-commerce did not change what a saved product link meant.
Choose a durable business namespace for a new staff directory, not its sidebar parent, technical
owner or translated label. Keep the published address when any of those change. This is separate
from [public storefront addresses](0038-storefront-registry-owns-public-addresses.md).

## Consequences

- `/{language}/katalog/produkty` and `/katalog/kategorie` address Products and their classification.
  Categories of chat channels would have a different namespace. A shop's navigation is not a
  Product Category. `/cenotvorba/ceniky` is a read-only view of prices, not a new identity for a
  Price Group. A detail selects the group's prices in the current authorized scope, not a frozen
  quote. An ambiguous scope must not silently select a different price.
- A detail adds one opaque ID. Filters, order, paging, tabs and selections belong in the query.
  Sharing a URL shares neither a session nor authority. The recipient still needs access to the
  destination and the data in their current company.
- These addresses are the baseline. Do not publish aliases for the previous Operations paths.
  A module transfer moves the binding, not the URL. Reserve the entire detail path so even an ID
  like `new` cannot be captured by a later static page. Pin literal bookmarks in tests independently
  of link builders. If the meaning changes, give the new concept its own address.
