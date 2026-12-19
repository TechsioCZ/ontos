# Czech DIČ checks with VIES

Party Registry owns the protected `POST /party-registry-api/reads/vies-lookup` read (`party.registry.vies-lookup.read`). Its input is `{ "dic": "CZ48039101" }`. Czech DIČs have the prefix CZ and 8–10 digits. The server sends only `countryCode` and `vatNumber` (a string, retaining leading zeroes) to the [European Commission VIES REST service](https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number). No requester credentials, names or addresses are sent. Access evidence is metadata only.

- `VALID`: registration for intra-EU VAT transactions was confirmed. The preview shows the registered name and address if disclosed; `---` means undisclosed. A different ARES name triggers a warning, never a correction.
- `INVALID`: the member state answered negatively for this exact DIČ. This is not evidence that a company does not exist or that it is not registered domestically. Staff may record the identifier; checkout asks the shopper to correct or omit it.
- `UNAVAILABLE`: no definitive result. This includes member-state errors, throttling, timeouts, unsupported responses and mismatched echoes. Checkout accepts the order and shows staff that the DIČ is unverified.

One upstream call at a time per service instance, six seconds including queue time, no automatic retries. Concurrent checks coalesce by DIČ. The bounded cache holds 256 definitive results for five minutes, preserving the original UTC `checkedAt`; failures are not cached. The delegated checkout read has an eight-second overall budget.

Party Actions obtain evidence before opening the write transaction, independently of browser previews. The new official identifier and the staff order snapshot each retain only status and timestamp, not registry names or addresses. Historical records have no observation. Customer order responses omit it. Merchandise checks only real submissions with a DIČ; a prior placement takes precedence over a later check. The observation is not part of the idempotency payload. VIES never changes Tax, prices, VAT rates, or exemptions.
