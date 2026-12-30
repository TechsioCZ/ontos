# Reference storefront

One deployment serves one Storefront Application. Storefront Registry owns public hosts, language routes, canonical addresses and redirects under #2244. The backend asks D24 for the current binding on each request. It keeps OAuth credentials and call limits in process memory.

## Deployment

Set `ONTOS_STOREFRONT_CLIENT_ID`, `ONTOS_STOREFRONT_CLIENT_SECRET` and `STOREFRONT_PORT`. Set `ONTOS_STOREFRONT_DEPLOYMENT_PROFILE` to a JSON object with the following fields.

- `application` identifies the expected tenant, storefront key and Registry UUID.
- `d24` specifies the API base URL, token URL and channel. A configured market and selling legal entity must be supplied together.
- `ingress.hostSource` is `HOST` or `TRUSTED_FORWARDED_HOST`. Use the latter only behind a proxy that overwrites that header.
- `contentUses` and `reservedPaths` describe the renderer. Supply only `measurementParameters` and `measurementPrefixes` under `queryClasses`.

Set `routing.variantParameter` in Registry to enable exact Variant links from Search. The renderer uses `variant` when Registry omits the name. Bare `localhost` requires both D24 endpoints on loopback. Keep it separate from measurement parameters and their prefixes.

Remove `profileVersion`, `queryClasses.variantParameter`, `approvedHosts`, `languages` and `defaultLanguage` from older profiles. Configure them in Registry before starting the server. An empty set of active hosts or languages serves no pages. A missing routing configuration returns 503. The server requires no database, migration step, recovery directory, URL manager grants or consumer registration.

Set `ONTOS_STOREFRONT_NOT_FOUND_FLOOR` above the slowest read of a hidden target. The default is two seconds.

Set `ONTOS_CORE_MEDIA_PUBLIC_BASE_URL` to the API base of the Shell as a visitor's browser reaches it, for example `https://host/shell-super-app-api`, to show the images of Content. The server then addresses a placed image as `<base>/core/media/public/<publicId>` and allows the origin of the base in `img-src`. It must be an `https` URL (`http` only for localhost) without a query or fragment; any other value refuses the start. An image without a current Core Media public-use grant is shown as its words only. Unset, no image is shown.

## Search

The app owns `GET /search` and `POST /search`. Do not use `search` for a Registry address or language segment. The app refuses or shadows it.

The first HTML contains the form. After hydration the browser posts questions to `/search` with `Accept: application/vnd.ontos.search+json`. The guard calls the Commerce Storefront API for `search.suggestions`, `search.full` and `search.list`.

On HTTPS the hydrated search page posts account state, email sign-in, company selection and sign-out to `/search/account`. Keep this path on the approved shop origin. Forward `Origin`, `Sec-Fetch-Site`, `X-Ontos-Account` and cookies intact. Do not cache these requests or search answers. The BFF issues a Secure, HttpOnly `__Host-ontos-session` and validates `ontos-company` against the current D24 `me` grants. Sign-out revokes the portal session and clears both cookies.

Set these **server-only** settings on both shops:

- `ONTOS_STOREFRONT_PORTAL_AUTH_URL`: the HTTPS portal authentication base, including its route prefix, without credentials, query or fragment. The BFF appends `/sign-in/email` and `/sign-out` and expects `SESSION_CREATED` with one portal session cookie and `SESSION_REVOKED`, respectively.
- `ONTOS_STOREFRONT_PORTAL_ORIGIN`: the exact HTTPS origin trusted by that portal for these POSTs, without a path or trailing slash. Use the same portal session authority that D24 accepts.

Configure `d24.marketId` and `d24.sellingLegalEntityId` together for fresh browser contexts without an `ontos-market` selection. B2C guests see no prices. A shopper with exactly one active Retail profile gets one-unit pricing on the first list page. Missing prices and unavailable pricing are different states. B2C asks for stock with a known market. B2B requires a session, an authorized company and a market, and never requests stock.

### Mandatory signed journeys on DEV

From `app/apps/storefront-reference`, run `pnpm exec e2e run --config e2e-signed.config.ts` with Chromium installed (`pnpm exec e2e-web install chromium`). Inject credentials privately into the process environment, never command arguments. Do not enable debugging, recording, filters or retries. The run prints only the two journeys and their outcomes. Require both PASS lines and a successful exit. `pnpm exec e2e list --config e2e-signed.config.ts` only checks discovery.

Set `RUN_PRODUCT_NAME` to a linked public Product returned by the Retail shop's guest query. All names below have the **`STOREFRONT_LIVE_` prefix**:

- `LOGIN_PATH`: `/search?lang=cs-CZ` or another local search path shared by both shops. `BASE_URL` and `B2B_BASE_URL` are distinct HTTPS origins without trailing slashes. `LANGUAGE` and `B2B_LANGUAGE` are their enabled Czech or English language tags.
- `EMAIL`, `PASSWORD`: Retail shopper. `QUERY` returns the public control as Guest and linked `PRICED_NAME` and `NO_PRICE_NAME` as Retail. Use a non-exact Product-level match with one price (`AMOUNT` as a decimal, `CURRENCY` as a three-letter uppercase code) and a distinct Product with no price. The priced Product must also appear in suggestions. Retail-only Products need not be public.
- `A_EMAIL`, `A_PASSWORD`, `B_EMAIL`, `B_PASSWORD`: two different B2B buyers. `COMPANY` and `OTHER_COMPANY` are their respective lowercase counterparty UUIDs. B must not have A's grant. `B2B_QUERY` returns exactly two linked Products for A (`SHARED_NAME` and `PRIVATE_NAME`) and only the shared one for B, including suggestions. `PRIVATE_QUERY` is a distinct search term matching only A's private Product and nothing for B. Enable exact totals and avoid unrelated suggestion groups. Never use the public control as the private Product.

## Sign-in

The sign-in page is `/sign-in` and is a small form over the existing Commerce Portal Auth of Customer Context; the storefront has no auth system of its own. Add `/sign-in` to `reservedPaths` of the deployment so that the address authority does not decide it. Set `ONTOS_STOREFRONT_PORTAL_AUTH_BASE_URL` to the base the portal's session routes are under, as the storefront's backend reaches them, for example `https://host/commerce-customer-context-api/api/portal-auth`. It must be an `https` URL (`http` only for localhost) without a query; any other value refuses the start. Unset, nobody can sign in and the sign-in route answers that it is unavailable.

The browser asks the backend at `/_bff/session` (`POST` signs in, `DELETE` signs out, `GET` says whether the browser holds a session). Each is one request of the portal. The portal's session token is kept in the HttpOnly `__Host-ontos-session` cookie, never in an answer, and the Guest cookie is not touched, so the Cart offers the choice between the two Carts after signing in. A session the owner says is over is forgotten by the browser, and the page asks for a sign-in that returns to the same page; only a path of this storefront is ever followed after signing in.

## Checkout

Checkout is the `/checkout` page. Add `/checkout` to `reservedPaths` of the deployment so that the address authority does not decide it. The page is a client island. It calls only the backend routes `GET /_bff/checkouts/current`, `PUT /_bff/checkouts/current/choices`, `POST /_bff/checkouts/current/price-consent`, `POST /_bff/checkouts/current/submissions` and `GET /_bff/checkouts/{cartId}/submissions/{submissionId}?revision=`. The backend relays each one as a single request to the Storefront API (ADR-0041) and adds the visitor's own session or Guest cookie and market. Every change carries the `x-csrf-token` from `/_bff/token`, an `Idempotency-Key` and `If-Match`. Only Problem Details declared for the operation reach the browser.

The tab keeps a submission the customer decided in session storage. A lost response allows an exact retry with the same key. After `409 ACTION_ALREADY_COMMITTED`, the recorded call may have been refused. The tab keeps the original Cart ID, revision and review ID and shows an unknown outcome. Both refresh and the status button read that submission by its review ID without repeating the command. The storage holds no secret and grants nothing.

## Publishing

Use `change-storefront-language` to create, prepare, enable or disable a language. Use the Registry address Actions to publish paths. A new language needs its own addresses and published representations. An alias names a target and follows its current canonical address in one hop. A disabled language stops serving its aliases as well.

## Sitemap relay

Set `ONTOS_STOREFRONT_SITEMAP_RELAYS` to a JSON array with one entry per site scope, for example
`[{"host":"shop.example.org","pathPrefix":"/","documentUrl":"https://publication.example.org/channel-publication/public/<key>"}]`.
Use the stable public document URL that Channel Publication issues for the scope. A language or address change requires
no deployment change. The storefront forwards index and part requests, lists the index in `/robots.txt` and serves
the relay statement under `.well-known/ontos-sitemap-relay.json` in the scope directory. It keeps no XML or validators.
A disabled index or an unbound host cannot serve the sitemap.

## Ports without an owner yet

A Product Category and the Content of a Variant or a Category are never disclosed: the Storefront API has no read for
them. Category listings are not rendered.
