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

/** What the clock's last look at a category found wanting. */
export type CategoryMissReason =
  /** No card in a list that is ready: none at all, no list, or a list that is being renewed. */
  | 'no-ready-cards'
  /** A card whose price is absent, empty or hidden. */
  | 'price-not-visible'
  /** Every card has its say, but none of them a price. */
  | 'no-price'
  /** The prices were there, but not yet for long enough. */
  | 'not-stable'
  | 'unknown';

/** One closed word about the clock's last look: no count, text, price, name or address. */
export interface CategoryMiss {
  reason: CategoryMissReason;
}

/**
 * The answers of one kind that the browser lists. It lists a request only once it is over and never with its method, so
 * none listed does not mean that none was sent.
 */
export interface Answers {
  /** Answered with success. */
  ended: number;
  /** Refused, failed or given up. */
  failed: number;
  firstMs: number | null;
  lastMs: number | null;
  /** When the page asked. Null unless exactly one is listed and it succeeded: of several, nothing says which it was. */
  startMs: number | null;
  /** Listed without an end or without a status. */
  unclear: number;
}

/** What the cart page asks for. `incomplete`: the browser's list was full, so nothing can be counted. */
export type CartAnswers =
  | 'incomplete'
  | {
      /** Who is signed in. */
      account: Answers;
      /** The customer's carts, with the first totals of a cart page. A save looks the same. */
      carts: Answers;
      /** The cart's totals asked for on their own. */
      checks: Answers;
    };

/**
 * The signed-in product's own request for its prices, as the browser lists it: only once its whole reply is over. The
 * recommended cards come in the same reply, so its end is not the moment the prices arrived.
 */
export interface PricingCall {
  /** Like `startMs`. */
  endMs: number | null;
  /** Refused, failed or given up. */
  failed: number;
  /**
   * When the reply began: not when a price arrived, nor the time the server took. Null also when the browser withholds
   * it, when its order is impossible, or when it was only an interim answer.
   */
  firstByteMs: number | null;
  listed: number;
  /** Null unless exactly one is listed and it succeeded: of several, nothing says which brought the price. */
  startMs: number | null;
  /** Listed without an end or without a status. */
  unclear: number;
}

export interface Visit {
  /** Only for visits that ask for it; null when it could not be read. */
  cartAnswers?: CartAnswers | null;
  /**
   * From the start of the navigation until the last byte of the document's own response, for visits that ask for it. Null
   * when that is unknown. It does not say what the content came with: the page may fetch the same content again meanwhile.
   */
  documentEndMs?: number | null;
  /** The document's own response had not ended when the visit was read, so its end is not merely unknown. */
  documentUnfinished?: true;
  /** Only for visits that ask for it. The first text or picture, whatever it is; null when it could not be read. */
  firstPaintMs?: number | 'none' | 'unsupported' | null;
  /** Only for visits that ask for it; null when it could not be read, `incomplete` when the browser's list was full. */
  pricingCall?: PricingCall | 'incomplete' | null;
  /** From the start of the navigation until the content was on screen for good; null when it never was. */
  shownMs: number | null;
  firstByteMs: number | null;
  /** Requests that went to the network, the document included. Answers from the browser's own cache do not count. */
  requests: number;
  /** Only for a home or a category that was never shown, when its page could still be asked. */
  miss?: HomeMiss | CategoryMiss;
}

interface Clock {
  kind: PageKind;
  shownAt: number | null;
  settled: boolean;
  miss?: () => HomeMiss | CategoryMiss;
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
  const clock: Clock = { kind, settled: false, shownAt: null };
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
  // What the last look found wanting: a failed visit tells this, and never looks at a page that may have changed since.
  let unmet: CategoryMissReason | null = null;
  const pricedCards = (region: string) => {
    const cards = all(`${region} article`);
    const prices = cards.map((card) => card.querySelector('[data-sf-product-price]'));
    // A card can say "on order" or "price unavailable" instead, but an empty one is still waiting.
    if (cards.length === 0) {
      unmet = 'no-ready-cards';
    } else if (prices.every((cell) => visible(cell) && textOf(cell).trim() !== '')) {
      unmet = prices.some((cell) => cell !== null && price.test(textOf(cell))) ? null : 'no-price';
    } else {
      unmet = 'price-not-visible';
    }
    return unmet === null;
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

  if (kind === 'category') {
    clock.miss = (): CategoryMiss => ({ reason: clock.shownAt === null ? (unmet ?? 'unknown') : 'not-stable' });
  }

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

/** The ends of the answers of one kind, on the browser's own clock. */
interface ReadAnswers {
  at: number[];
  failed: number;
  startAt: number | null;
  unclear: number;
}
interface ReadPricing {
  at: { end: number; firstByte: number | null; start: number } | null;
  failed: number;
  listed: number;
  unclear: number;
}

/** Waits inside the page, so that asking for the result does not slow down what is measured. */
const readClock = async (timeoutMs: number) => {
  const clock = (window as unknown as { akrosPageClock?: Clock }).akrosPageClock;
  const giveUpAt = performance.now() + timeoutMs;
  while (!(clock?.settled && document.readyState === 'complete') && performance.now() < giveUpAt)
    await new Promise((resolve) => setTimeout(resolve, 50));
  let miss: HomeMiss | CategoryMiss | null = null;
  try {
    if (!clock?.settled) miss = clock?.miss?.() ?? null;
  } catch {
    // The visit failed already; its reason stays unknown.
  }
  const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
  // After a move to another address without a new document, the entry speaks for a page the customer has left.
  const isSameAddress = navigation !== undefined && navigation.name === location.href;
  const isFull = resources.length >= 5000;
  // All of it stays in here: the browser is given this function alone.
  const listed = (isAsked: (entry: PerformanceResourceTiming) => boolean) => {
    const asked = resources.filter(isAsked);
    const over = asked.filter((entry) => entry.responseEnd > 0 && entry.responseStatus !== undefined);
    const good = over.filter((entry) => entry.responseStatus >= 200 && entry.responseStatus < 300);
    return { asked, failed: over.length - good.length, good, unclear: asked.length - over.length };
  };
  const readPaint = (): number | 'none' | 'unsupported' | null => {
    if (clock?.kind !== 'home') {
      return null;
    }
    const paint = performance.getEntriesByType('paint').find((entry) => entry.name === 'first-contentful-paint');
    if (paint) {
      return performance.timeOrigin + paint.startTime;
    }
    return PerformanceObserver.supportedEntryTypes.includes('paint') ? 'none' : 'unsupported';
  };
  const readPricing = (): ReadPricing | 'incomplete' | null => {
    if (clock?.kind !== 'product') {
      return null;
    }
    if (isFull) {
      return 'incomplete';
    }
    if (!isSameAddress) {
      return null;
    }
    // The page asks its own address for the prices. Next marks every other read of a page with `_rsc`.
    const [page] = location.href.split('#', 1);
    const { asked, failed, good, unclear } = listed(
      (entry) => entry.initiatorType === 'fetch' && entry.name.split('#', 1)[0] === page,
    );
    const [only] = asked.length === 1 ? good : [];
    // The browser says 0 for a time it withholds, which breaks the order as well.
    const hasFirstByte =
      only !== undefined &&
      only.startTime <= only.requestStart &&
      only.requestStart <= only.responseStart &&
      only.responseStart <= only.responseEnd &&
      (!('firstInterimResponseStart' in only) || only.firstInterimResponseStart === 0);
    return {
      at: only
        ? {
            end: performance.timeOrigin + only.responseEnd,
            firstByte: hasFirstByte ? performance.timeOrigin + only.responseStart : null,
            start: performance.timeOrigin + only.startTime,
          }
        : null,
      failed,
      listed: asked.length,
      unclear,
    };
  };
  const readAnswers = (): Record<'account' | 'carts' | 'checks', ReadAnswers> | 'incomplete' | null => {
    if (clock?.kind !== 'cart') {
      return null;
    }
    if (isFull) {
      return 'incomplete';
    }
    const { origin } = new URL(location.href);
    const answered = (path: string): ReadAnswers => {
      const { asked, failed, good, unclear } = listed(
        (entry) => entry.name.split(/[?#]/u, 1)[0] === `${origin}${path}`,
      );
      const [only] = asked.length === 1 && isSameAddress ? good : [];
      const hasStart = only !== undefined && only.startTime > 0 && only.startTime <= only.responseEnd;
      return {
        at: good.map((entry) => performance.timeOrigin + entry.responseEnd),
        failed,
        startAt: hasStart ? performance.timeOrigin + only.startTime : null,
        unclear,
      };
    };
    return {
      account: answered('/api/ontos/account'),
      carts: answered('/api/ontos/carts'),
      checks: answered('/api/ontos/cart'),
    };
  };
  const readParts = () => {
    try {
      return { answers: readAnswers(), firstPaintAt: readPaint(), pricing: readPricing() };
    } catch {
      // The parts stay unknown; the visit keeps its times.
      return { answers: null, firstPaintAt: null, pricing: null };
    }
  };
  return {
    ...readParts(),
    documentEndAt: isSameAddress && navigation.responseEnd > 0 ? performance.timeOrigin + navigation.responseEnd : null,
    documentUnfinished: isSameAddress && navigation.responseEnd === 0,
    shownAt: clock?.settled ? clock.shownAt : null,
    firstByteAt: navigation && navigation.responseStart > 0 ? performance.timeOrigin + navigation.responseStart : null,
    kind: clock?.kind,
    requests: 1 + resources.filter((entry) => entry.transferSize > 0 || entry.decodedBodySize === 0).length,
    miss,
  };
};

/** What the clock needs of a browser. */
interface ClockBrowser extends Pick<Browser, 'goto'> {
  evaluate: (read: typeof readClock, timeoutMs: number) => ReturnType<typeof readClock>;
}

type Read = Awaited<ReturnType<typeof readClock>>;
type OwnTime = (at: number | null) => number | null;

const cartAnswersOf = (answers: Read['answers'], own: OwnTime): CartAnswers | null => {
  if (answers === null || answers === 'incomplete') {
    return answers;
  }
  const answersOf = ({ at, failed, startAt, unclear }: ReadAnswers): Answers => ({
    ended: at.length,
    failed,
    firstMs: at.length === 0 ? null : own(Math.min(...at)),
    lastMs: at.length === 0 ? null : own(Math.max(...at)),
    startMs: own(startAt),
    unclear,
  });
  return {
    account: answersOf(answers.account),
    carts: answersOf(answers.carts),
    checks: answersOf(answers.checks),
  };
};

const pricingCallOf = (pricing: Read['pricing'], own: OwnTime): PricingCall | 'incomplete' | null => {
  if (pricing === null || pricing === 'incomplete') {
    return pricing;
  }
  const { at, ...counts } = pricing;
  const startMs = own(at?.start ?? null);
  const endMs = own(at?.end ?? null);
  // One stale or impossible time makes the other worthless too.
  const isOwn = at !== null && at.end >= at.start && startMs !== null && endMs !== null;
  return {
    ...counts,
    endMs: isOwn ? endMs : null,
    firstByteMs: isOwn ? own(at.firstByte) : null,
    startMs: isOwn ? startMs : null,
  };
};

/** What the page of this kind tells besides its times. */
const partsOf = (
  { answers, firstPaintAt, kind, pricing }: Read,
  own: OwnTime,
): Pick<Visit, 'cartAnswers' | 'firstPaintMs' | 'pricingCall'> => {
  if (kind === 'home') {
    const isTime = firstPaintAt !== 'none' && firstPaintAt !== 'unsupported';
    return { firstPaintMs: isTime ? own(firstPaintAt) : firstPaintAt };
  }
  if (kind === 'product') {
    return { pricingCall: pricingCallOf(pricing, own) };
  }
  return kind === 'cart' ? { cartAnswers: cartAnswersOf(answers, own) } : {};
};

/**
 * Opens the address and waits for its content. The start is taken before the browser is told to go, so a page that
 * sends the customer on to another document is charged for both.
 */
export async function visit(
  browser: ClockBrowser,
  url: string,
  timeoutMs = 30_000,
  withDocumentEnd = false,
  withParts = false,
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
      // A time from before this navigation belongs to another one; it must not read as 0 ms.
      const own = (at: number | null) => (at !== null && at < startedAt ? null : since(at));
      return {
        shownMs: since(read.shownAt),
        firstByteMs: since(read.firstByteAt),
        requests: read.requests,
        ...(read.miss && { miss: read.miss }),
        ...(withDocumentEnd && {
          documentEndMs: own(read.documentEndAt),
          ...(read.documentUnfinished && { documentUnfinished: true as const }),
        }),
        ...(withParts && partsOf(read, own)),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { shownMs: null, firstByteMs: null, requests: 0 };
}
