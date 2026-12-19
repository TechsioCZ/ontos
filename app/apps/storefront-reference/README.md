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

## Search

The app owns `GET /search` and `POST /search`. Do not use `search` for a Registry address or language segment. The app refuses or shadows it.

The first HTML contains the form. After hydration the browser posts questions to `/search` with `Accept: application/vnd.ontos.search+json`. The guard calls the Commerce Storefront API for `search.suggestions`, `search.full` and `search.list`.

The app reads `__Host-ontos-session` for sign-in and `ontos-market` for the market. The account area selects the company. This app only reads its `ontos-company` cookie. B2B search requires a session, a company and a market.

B2C uses Guest discovery. The app never requests Retail prices, so it shows no prices. For B2C with a known market, list searches request live stock. The listing shows the product stock state and in-stock facet count. It omits amounts because the listing contract supplies neither unit nor variant labels. The app refuses a stock filter combined with a cursor. An outage means unknown stock, not zero availability. B2B never requests stock.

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
them. Media bytes and Category listings are not rendered.
