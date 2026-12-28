# Content links from Search for #1704 and #2367

26 December 2026. **Local F4/F5 passed. Deployed click-through remains `NOT_RUN`.** This covers part of
[#1704](https://github.com/TechsioCZ/ontos/issues/1704) (H1-05 and withdrawal in H1-07).

The original CI case passed in run 51845804474, Owner Integration 17/26. The first local extension recorded
at `82aff46959` passed in 287 s but moved a Tenant article and withdrew a different Storefront article.
The following run moves and withdraws the **same** Storefront article. These steps await CI.

## Local exchange

[Case F4/F5](../../../scripts/integration/commerce-search-discovery.test.mts) and its
[link assertions](../../../scripts/integration/support/commerce-search-discovery-links.mts) ran at
`37e4f9c116` with the Shell built at that revision. The Search, Registry, Content and D24 server artifacts
reported `99656a3056`. From `app/`, one case passed in 4m 48s and the name filter excluded four others.

```sh
mise exec -- pnpm exec rstest --project integration scripts/integration/commerce-search-discovery.test.mts --pool.maxWorkers 1 -t 'F4/F5' --reporter verbose
```

Search for `Keramika region` used `cs-CZ` and B2C. Content Actions published three articles for
`discovery-regional-news`, one each for the Tenant, Channel and East Storefront. Registry Actions assigned
addresses. Search asks Registry under its own grant for eligible targets when the reader is installed.

1. East (`links.example.com`) initially showed only the two shared articles. Assigning the East-only address
   made three. West (`west.example.com`) retained only the shared two. The other shop's link and the East
   link under B2B returned 403. The East-only path on West returned `UNKNOWN`.
2. Both the Tenant and East-only articles moved on East. Search returned the new canonical URLs. The earlier
   URLs resolved as `PERMANENT` aliases. D24 returned the same Content, variant, revision, use, scope, language,
   title and paragraph through each URL. West retained its own shared addresses.
3. Content withdrew the East-only revision while leaving the Registry addresses in place. The first East Search
   response listed only two articles, `Keramika region centrala` and `Keramika region obchod`. Both links opened.
   Both saved East-only URLs returned `UNKNOWN`. West still opened both shared articles.

| East Storefront observation           | Value                                                       |
| ------------------------------------- | ----------------------------------------------------------- |
| Original Search URL                   | `https://links.example.com/clanky/zpravy-vychod`            |
| Moved Search URL                      | `https://links.example.com/clanky/zpravy-vychod-nove`       |
| Content                               | `71179a72-3e07-4438-91ad-ee7c9059b894`                      |
| Variant                               | `589df714-b8fe-468d-8a9e-09a546d11815`                      |
| Revision                              | `384b3d79-bf8b-4526-bb7a-50a2787be6d4`                      |
| Withdrawal receipt                    | Same IDs, publication version 2, change position 18         |
| Serving Content unit before and after | `9c3f840e-8542-4f72-9384-17b504abb9af`, covered position 17 |

A [scripted two-response check](../../../scripts/tests/commerce-search-discovery-links.test.mts) verifies that
a temporary sibling cannot hide an old URL or a withdrawn article behind a successful retry.

## Missing proof, wrong language and an unavailable Registry

These unit tests use prepared Registry answers. At `5cfb3125de` all 39 tests passed in the five files
below under `verticals/commerce-search/tests/unit/`.

| Case                                                                    | Test file                                                                |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| no link shared across languages or unverified scopes                    | `storefront-link-attach.test.ts`                                         |
| a confirmed absence of a route is kept apart from an outage             | `storefront-link-mapping.test.ts`, `storefront-addresses-lookup.test.ts` |
| an answer for another target, use or language is refused                | `storefront-link-mapping.test.ts`, `storefront-addresses-lookup.test.ts` |
| no stale Content URL on absence or 403, recovery uses the new URL       | `storefront-address-lookup-runtime.test.ts`                              |
| a moved Product or Category gives only its new address on the next page | `storefront-link-changes.test.ts`                                        |

## Limits

- The links are opened through the storefront edge's API. No browser and no storefront page took part.
- Data, sign-in keys and hosts are test fixtures on local PostgreSQL and SpiceDB.
- A search and click on a deployed environment is **`NOT_RUN`**. It needs an environment with this version, a published
  article with an address, and the person who runs it.
- Returning an article to its own earlier address stays refused ([#2244 verification](../1562/2244-verification.md)).
  Registry and the product owner still need to decide #1571.
- The shared proof with the sitemap belongs to #2244 and #1747.
