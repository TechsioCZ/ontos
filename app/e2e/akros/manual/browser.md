# Manual shopper: guest journeys A, B and C in a real browser

A diagnostic for a person at a terminal. No suite or CI job picks it up. It opens STABLE as new, anonymous guests, stops
at a review that could be sent and empties its own cart. It never places an order.

```sh
cd app/e2e/akros
npm ci && npm run install:browser   # once
node manual/browser.ts --target=ontos-stage-akros.web-revolution.cz --layout=desktop --paths=ABC --passes=2 \
  --region=prague-office > /private/folder/desktop-abc.ndjson
```

| Option     | Values             | Meaning                                                                             |
| ---------- | ------------------ | ----------------------------------------------------------------------------------- |
| `--target` | the one host above | required; the confirmation of a live run, not a choice. `AKROS_URL` is not read     |
| `--layout` | `desktop` `mobile` | required; mobile adds touch, 4× slower CPU, 150 ms latency and 1.6/0.75 Mbit/s      |
| `--region` | a short label      | required; where this machine is                                                     |
| `--paths`  | e.g. `ABC`, `CBA`  | order and choice of journeys; default `ABC`                                         |
| `--passes` | `1` or `2`         | `2` repeats each journey as the same guest with the browser cache kept; default `1` |

For a comparison run both layouts with `ABC` and `CBA`, one after another. `AKROS_IMPORT_RUNNING` (`yes`/`no`) is copied
into the output. Exit codes: 0 verified, 1 failed or with findings, 2 wrong arguments.

Checks without a browser or network: `node --test manual/browser.test.ts` and
`npx tsc -p manual/browser.tsconfig.json`.

## Journeys

- **A**: home, Šrouby, concrete screws, family with 2 variants, item-10912, back, again, add.
- **B**: address of item-7904 (47 variants), switch to item-5568 and back, add a package, cart, one quantity step,
  reload, remove, add again.
- **C**: page 2, another product, DIN 933/A2 (350 variants), filter to M12×85 and press item-28 at once, the same press
  on a settled row, add, compare with its direct address, add item-10912 as a second line.
- All end with cart, pickup, cash and a synthetic address at the enabled review. Codes, variant counts, stock, quantity, VAT
  and prices are read live and compared from the product page to the shop's last quote.

Nothing sleeps or retries. In C the first press follows the filter with no settling. If it misses the row the step is
`missed`, the run ends with exit code 1, and the settled press shows whether the row works at all.

## Safety

`browser-guard.ts` lists what may leave the browser. The only write is `POST /api/ontos/cart` with this journey's own
goods, which does not place an order. The owner may retain invocation and audit evidence. Any other write, page or API read is refused and ends the
journey.

Every request of the tab is paused and judged, whatever its type:

- Other origins get nothing, pictures, scripts and fonts included. Such a file is refused and counted; the
  journey goes on.
- The API answers only listed addresses and only `fetch`/XHR. An API address in a picture, script tag or beacon, or one
  written so that a server could read it differently, ends the journey.
- Files come only from the shop's own file folders and its image service, which may not be pointed at the API.

Tabs, workers, sockets and peer connections have a network the guard does not see. A script that runs before the page's
own ones refuses them, including links and forms that open a tab, and ends the journey. Service workers are blocked. As a
second line the browser is started so that it can resolve no host but the shop. Left over: a tab opened by other means
(such as a modifier key or a form sent by script) is closed only after it appears, so its first request to the shop
itself may have left.

Each journey has its own browser context. Ctrl-C closes the tab and then empties the cart in a new one; a cart with
any other goods is left alone and reported. Wait for the `cleanup` line before closing the terminal. `kill -9` skips it, but the cart exists only in that discarded browser.

The address form sends its synthetic street to the shop's address suggestions, as it does for every shopper.

## Output

One JSON object per line, each with `run`; journey records also have `attempt`, `path` and `pass`. All times are UTC.

- `step`: `op` (such as `A04-product-2`), `ms` from the action to the result on the page, `marks` (first price, filter typed,
  row reachable), TTFB, LCP so far, layout shift, long tasks and the longest interaction since the previous step.
  `transition` tells a new document from a client navigation.
- `request`: documents, RSC and API calls by the `op` that **sent** them, with `traceId`, status, time to headers, size, browser cache
  and `x-nextjs-cache`. `canceled` is a request the page gave up.
  `traceId` is random and new for each request and each hop of a redirect. It went out in `traceparent` in place of any
  the page had set; find the same `traceId` in the shop's telemetry. Files have none and are only counted per `op`.
- `finding`: a wrong focus or a missed press. `note`: the layout had no visible link, so the address was opened.
- `review`: quotes sent up to the review, next to the 4/8/5 expected when this was written.
- `journey-end`: outcome, quotes and static files per `op`, refused requests by reason and the number of page errors.

No address, slug, page text, contact, header value or error message of the browser is written. Each attempt appears,
also when it fails; keep failed attempts with the good ones.

## Limits

- Every request, files included, waits for the guard's answer over CDP, also one the browser cache then serves. The delay
  has not been measured separately. It is part of `ms`, TTFB and
  LCP. Do not compare with runs made when files were not paused. Playwright's own routing is not used because it switches
  the browser cache off.
- Third-party files are refused, so their cost to a real shopper is missing.
- `ms` ends at the first look (every 16 ms) that finds the result, not after the half second of `page-times`.
- It does not know which build answers or whether the server's cache was warm. Record the release separately.
- A `traceId` proves only what the browser was told to send. A request answered by the browser cache (`cache`), refused or
  given up may be unknown to the shop, and the edge may answer or change one on the way. Without a match use `op` and UTC
  time.
- Behind an HTTP proxy the browser cannot find the proxy's host and the run fails.
