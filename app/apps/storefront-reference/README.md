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
