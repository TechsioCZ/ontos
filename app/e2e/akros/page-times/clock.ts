import type { Browser } from '@e2e-dev/web';

/** What a customer opens a page for. The clock stops when that is on screen, not when the document has loaded. */
export type PageKind = 'home' | 'category' | 'product' | 'search' | 'cart' | 'checkout' | 'orders' | 'account';

/** Why the home never counted as shown. Only what the page's own markers prove; anything else is `unknown`. */
export type HomeMissReason =
  | 'no-cards'
  | 'loading'
  | 'price-unavailable'
  | 'price-hidden'
  | 'cards-replaced'
  | 'unknown';

/** The featured cards at the moment the visit gave up, as counts alone: no text, price, name or address. */
export type HomeMiss = {
  reason: HomeMissReason;
  cards: number;
  /** Cards with a visible amount. */
  priced: number;
  /** Cards that say the price is unavailable. */
  unavailable: number;
  /** Cards whose price cannot be seen, those of a streamed part not yet put in place included. */
  hidden: number;
  /** Cards without any price text yet. */
  waiting: number;
  /** How often cards that had shown their prices were taken out of the page. */
  replaced: number;
};

export interface Visit {
  /**
   * From the start of the navigation until the last byte of the document's own response, for visits that ask for it. Null
   * when that is unknown. It does not say what the content came with: the page may fetch the same content again meanwhile.
   */
  documentEndMs?: number | null;
  /** The document's own response had not ended when the visit was read, so its end is not merely unknown. */
  documentUnfinished?: true;
  /** From the start of the navigation until the content was on screen for good; null when it never was. */
  shownMs: number | null;
  firstByteMs: number | null;
  /** Requests that went to the network, the document included. Answers from the browser's own cache do not count. */
  requests: number;
  /** Only for a home that was never shown, when its page could still be asked. */
  miss?: HomeMiss;
}

interface Clock {
  shownAt: number | null;
  settled: boolean;
  miss?: () => HomeMiss;
}

/**
 * Runs in every document before its own scripts and looks about as often as a screen draws. Content that is replaced by a
 * placeholder again starts the wait anew: a price that flashes and disappears is not a price the customer has.
 * It only tests whether text is present and never hands page text out, because account pages show personal data.
 */
export function startPageClock(kind: PageKind): void {
  if (window.top !== window) return;
  const holdMs = 500;
  // A timer, not animation frames: a headless browser without a display may draw none, and the page would look broken.
  const lookEveryMs = 16;
  const clock: Clock = { shownAt: null, settled: false };
  (window as unknown as { akrosPageClock: Clock }).akrosPageClock = clock;
  performance.setResourceTimingBufferSize(5_000);

  const price = /\d[\d\s]*(?:,\d{1,2})?\s*Kč/u;
  // A streamed part waits in a hidden container until React puts it in place, so being in the document is not enough.
  const visible = (element: Element | null | undefined): element is Element => {
    if (!element?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const box = element.getBoundingClientRect();
    return box.width > 1 && box.height > 1;
  };
  const all = (selector: string) => [...document.querySelectorAll(selector)];
  const textOf = (element: Element) => element.textContent ?? '';
  const pricedCards = (region: string) => {
    const cards = all(`${region} article`);
    const prices = cards.map((card) => card.querySelector('[data-sf-product-price]'));
    // A card can say "on order" or "price unavailable" instead, but an empty one is still waiting.
    return (
      cards.length > 0 &&
      prices.every((cell) => visible(cell) && textOf(cell).trim() !== '') &&
      prices.some((cell) => cell !== null && price.test(textOf(cell)))
    );
  };

  const shown: Record<PageKind, () => boolean> = {
    home: () => pricedCards('[aria-labelledby="featured-title"]'),
    category: () => pricedCards('[data-testid="category-product-list"]:not([data-pending])'),
    search: () => pricedCards('section[aria-labelledby="search-results-title"]'),
    product: () =>
      all('.sf-variant-table__amount, .sf-product-detail__price-row strong').some(
        (amount) => visible(amount) && price.test(textOf(amount)),
      ),
    cart: () => {
      const total = all('[data-sf-checkout-summary="ready"] dl dd').at(-1);
      const lines = all('[data-sf-line-state]');
      // The summary also says "ready" for a cart that is not loaded yet; a checked line proves OntOS answered.
      return (
        visible(total) &&
        /[1-9]/u.test(textOf(total)) &&
        price.test(textOf(total)) &&
        lines.some(visible) &&
        lines.every((line) => line.getAttribute('data-sf-line-state') !== 'unverified')
      );
    },
    checkout: () =>
      ['delivery', 'payment'].every((method) => all(`[data-sf-checkout-method="${method}"]`).some(visible)) &&
      all('[data-sf-checkout-methods-state]').length === 0 &&
      all('form[data-sf-hydrated]').length > 0,
    orders: () => {
      // "Shown 0 of 0" is the answer for a customer without orders; the loading text has no number.
      const count = all('[data-sf-account-body] output').some(
        (output) => visible(output) && /\d/u.test(textOf(output)),
      );
      const rows = all('[data-account-order-cards] li, [data-account-table] tbody tr');
      return count && (rows.length === 0 || rows.some(visible));
    },
    account: () =>
      all('[data-sf-account-body] h1').some((title) => visible(title) && textOf(title).trim() !== '') &&
      !all('[data-sf-account-body] output').some(visible),
  };

  // Looked up only when the home's prices appear or disappear, never on an ordinary look.
  const featured = '[aria-labelledby="featured-title"]';
  let shownCard: Element | null = null;
  let replaced = 0;
  // Asked once, after the visit has given up.
  const miss = (): HomeMiss => {
    const cards = all(`${featured} article`);
    const streamed = all('[hidden] [data-sf-product-listing="featured"] article').filter(
      (card) => card.closest(featured) === null && card.querySelector('[data-sf-product-price]') !== null,
    );
    const counts = { cards: cards.length, priced: 0, unavailable: 0, hidden: streamed.length, waiting: 0, replaced };
    for (const card of cards) {
      const cell = card.querySelector('[data-sf-product-price]');
      if (cell === null || textOf(cell).trim() === '') counts.waiting += 1;
      else if (!visible(cell)) counts.hidden += 1;
      else if (cell.querySelector('.sf-product-card__price-unavailable') !== null) counts.unavailable += 1;
      else if (price.test(textOf(cell))) counts.priced += 1;
    }
    let reason: HomeMissReason = 'unknown';
    if (replaced > 1) reason = 'cards-replaced';
    else if (counts.hidden > 0) reason = 'price-hidden';
    else if (counts.waiting > 0) reason = 'loading';
    else if (cards.length === 0)
      reason = all(`${featured} [aria-busy="true"], [data-route-loading]`).length > 0 ? 'loading' : 'no-cards';
    else if (counts.priced === 0 && counts.unavailable > 0) reason = 'price-unavailable';
    return { reason, ...counts };
  };
  if (kind === 'home') clock.miss = miss;

  const look = () => {
    if (!shown[kind]()) {
      if (shownCard !== null && !shownCard.isConnected) replaced += 1;
      shownCard = null;
      clock.shownAt = null;
    } else if (clock.shownAt === null) {
      clock.shownAt = performance.timeOrigin + performance.now();
      if (kind === 'home') shownCard = document.querySelector(`${featured} article`);
    } else if (performance.timeOrigin + performance.now() - clock.shownAt >= holdMs) {
      clock.settled = true;
      return;
    }
    setTimeout(look, lookEveryMs);
  };
  setTimeout(look, lookEveryMs);
}

/** Waits inside the page, so that asking for the result does not slow down what is measured. */
const readClock = async (timeoutMs: number) => {
  const clock = (window as unknown as { akrosPageClock?: Clock }).akrosPageClock;
  const giveUpAt = performance.now() + timeoutMs;
  while (!(clock?.settled && document.readyState === 'complete') && performance.now() < giveUpAt)
    await new Promise((resolve) => setTimeout(resolve, 50));
  let miss: HomeMiss | null = null;
  try {
    if (!clock?.settled) miss = clock?.miss?.() ?? null;
  } catch {
    // The visit failed already; its reason stays unknown.
  }
  const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
  // After a move to another address without a new document, the entry speaks for a page the customer has left.
  const isSameAddress = navigation !== undefined && navigation.name === location.href;
  return {
    documentEndAt: isSameAddress && navigation.responseEnd > 0 ? performance.timeOrigin + navigation.responseEnd : null,
    documentUnfinished: isSameAddress && navigation.responseEnd === 0,
    shownAt: clock?.settled ? clock.shownAt : null,
    firstByteAt: navigation && navigation.responseStart > 0 ? performance.timeOrigin + navigation.responseStart : null,
    requests: 1 + resources.filter((entry) => entry.transferSize > 0 || entry.decodedBodySize === 0).length,
    miss,
  };
};

/** What the clock needs of a browser. */
interface ClockBrowser extends Pick<Browser, 'goto'> {
  evaluate: (read: typeof readClock, timeoutMs: number) => ReturnType<typeof readClock>;
}

/**
 * Opens the address and waits for its content. The start is taken before the browser is told to go, so a page that
 * sends the customer on to another document is charged for both.
 */
export async function visit(
  browser: ClockBrowser,
  url: string,
  timeoutMs = 30_000,
  withDocumentEnd = false,
): Promise<Visit> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  try {
    await browser.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  } catch {
    return { shownMs: null, firstByteMs: null, requests: 0 };
  }
  while (Date.now() < deadline) {
    // Reading fails when the page moves on to another document; that document has its own clock.
    const read = await browser.evaluate(readClock, deadline - Date.now()).catch(() => undefined);
    if (read) {
      const since = (at: number | null) => (at === null ? null : Math.max(0, Math.round(at - startedAt)));
      return {
        shownMs: since(read.shownAt),
        firstByteMs: since(read.firstByteAt),
        requests: read.requests,
        ...(read.miss && { miss: read.miss }),
        ...(withDocumentEnd && {
          // An end from before this navigation belongs to another one; it must not read as 0 ms.
          documentEndMs:
            read.documentEndAt !== null && read.documentEndAt < startedAt ? null : since(read.documentEndAt),
          ...(read.documentUnfinished && { documentUnfinished: true as const }),
        }),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { shownMs: null, firstByteMs: null, requests: 0 };
}
