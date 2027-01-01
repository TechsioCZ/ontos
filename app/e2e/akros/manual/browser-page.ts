/**
 * One guarded tab: refuses what `browser-guard.ts` does not list, watches the network and the page's own timings, and
 * answers questions about the page. Output carries closed words, numbers and UTC times, never page text or addresses.
 */
import { isNativeError } from 'node:util/types';
import type { BrowserContext, CDPSession, Locator, Page, Response } from 'playwright-core';
import { judge, kindOf, pageOf, QUOTE_PATH, SHOP } from './browser-guard.ts';
import { newTrace, Traces, withTrace } from './browser-trace.ts';

const STEP_TIMEOUT_MS = 30_000;
const CART_KEY = 'akros-demo-cart-v3:AKROS-CZ';

export type Emit = (record: Record<string, unknown>) => void;
export const utc = (at: number) => new Date(at).toISOString();

/** A failure in our own words. Messages of the browser or the driver can quote the page, so they are not passed on. */
export class Stop extends Error {
  readonly code: 'check' | 'closed' | 'driver' | 'guard' | 'http' | 'timeout';
  readonly #what: string;
  get what(): string {
    return this.#what;
  }
  static is(value: unknown): value is Stop {
    return isNativeError(value) && #what in value;
  }
  constructor(code: Stop['code'], what: string) {
    super(`${code}: ${what}`);
    this.code = code;
    this.#what = what;
  }
}
export function must(ok: boolean, what: string): asserts ok {
  if (!ok) throw new Stop('check', what);
}

export interface StoredLine {
  variantId?: string;
  sku: string;
  quantity: number;
  quantityStep?: number;
  minimumQuantity: number;
  priceExcludingVatMinor?: number;
  vatRate?: number;
  stockCount: number;
}
interface Vitals {
  docAt: number;
  ttfbMs: number | null;
  lcpMs: number | null;
  cls: number;
  longTasks: { count: number; totalMs: number; maxMs: number };
  interaction: { count: number; maxMs: number };
}
interface Probe {
  now: () => number;
  visible: (element: Element | null | undefined) => boolean;
  all: (selector: string) => Element[];
  isPrice: (element: Element | null | undefined) => boolean;
  /** The first Czech number of a text, in hundredths; null without one. */
  minor: (text: string | null | undefined) => number | null;
  lines: () => StoredLine[];
  /** True when the product's own actions have handlers, which the shop shows by enabling them. */
  hydrated: () => boolean;
  drain: () => Vitals;
  /** The variant link the last click landed on; null for any other target. */
  clicked: { at: number; variant: string | null } | null;
  /** State of the settled-row check. */
  held: { node: Element; since: number; x: number; y: number } | null;
}
declare global {
  interface Window {
    akrosProbe?: Probe;
    /** Tells the run that the fence refused something. */
    akrosRefuse?: (what: string) => Promise<void>;
  }
}

const FENCED: readonly string[] = ['another tab', 'a worker', 'a socket', 'a peer connection'];

/**
 * Tabs, workers and sockets have a network of their own, which this tab's guard does not see, and the browser reports
 * them only once they exist. So every document loses the means to start them before its own scripts run.
 */
export function installFence(): void {
  const tell = (what: string) => {
    window.akrosRefuse?.(what).catch(() => undefined);
  };
  const shut = (name: string, what: string) => {
    if (!(name in window)) return;
    Object.defineProperty(window, name, {
      configurable: false,
      writable: false,
      value: function refused() {
        tell(what);
        throw new DOMException('Refused', 'SecurityError');
      },
    });
  };
  shut('open', 'another tab');
  for (const name of ['Worker', 'SharedWorker']) shut(name, 'a worker');
  for (const name of ['WebSocket', 'WebSocketStream', 'WebTransport']) shut(name, 'a socket');
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) shut(name, 'a peer connection');
  const isElement = (node: EventTarget | null): node is Element =>
    node !== null && 'nodeType' in node && node.nodeType === Node.ELEMENT_NODE;
  const keepHere = (event: Event, target: string | null | undefined) => {
    if (!target || ['_self', '_parent', '_top'].includes(target.toLowerCase())) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    tell('another tab');
  };
  window.addEventListener(
    'click',
    (event) => {
      const link = event
        .composedPath()
        .find((node): node is Element => isElement(node) && node.matches('a[href], area[href]'));
      if (link) keepHere(event, link.getAttribute('target'));
    },
    { capture: true },
  );
  window.addEventListener(
    'submit',
    (event) => {
      const form = isElement(event.target) ? event.target : null;
      keepHere(event, event.submitter?.getAttribute('formtarget') ?? form?.getAttribute('target'));
    },
    { capture: true },
  );
}

/** Runs in every document before its own scripts. The visibility and price rules are those of `page-times/clock.ts`. */
function installProbe(cartKey: string): void {
  if (window.top !== window) return;
  let [cls, lcp]: [number, number | null] = [0, null];
  let tasks: number[] = [];
  let interactions = new Map<number, number>();
  const observers: [PerformanceObserver, (entry: PerformanceEntry) => void][] = [];
  const observe = (type: string, take: (entry: PerformanceEntry) => void) => {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) return;
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) take(entry);
    });
    observer.observe({ type, buffered: true, ...(type === 'event' && { durationThreshold: 16 }) });
    observers.push([observer, take]);
  };
  observe('largest-contentful-paint', (entry) => {
    lcp = entry.startTime;
  });
  observe('longtask', (entry) => tasks.push(entry.duration));
  observe('layout-shift', (entry) => {
    const shift = entry as PerformanceEntry & { value: number; hadRecentInput: boolean };
    if (!shift.hadRecentInput) cls += shift.value;
  });
  observe('event', (entry) => {
    const { interactionId } = entry as PerformanceEntry & { interactionId?: number };
    if (interactionId) interactions.set(interactionId, Math.max(interactions.get(interactionId) ?? 0, entry.duration));
  });
  const price = /\d[\d\s]*(?:,\d{1,2})?\s*Kč/u;
  const visible: Probe['visible'] = (element) => {
    if (!element?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const box = element.getBoundingClientRect();
    return box.width > 1 && box.height > 1;
  };
  const all = (selector: string) => [...document.querySelectorAll(selector)];
  const probe: Probe = {
    all,
    clicked: null,
    held: null,
    visible,
    now: () => performance.timeOrigin + performance.now(),
    isPrice: (element) => visible(element) && price.test(element?.textContent ?? ''),
    minor: (text) => {
      const match = /(\d[\d\s]*)(?:,(\d{1,2}))?/u.exec(text ?? '');
      if (!match) return null;
      return Number(match[1]?.replaceAll(/\s/gu, '')) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
    },
    lines: () => JSON.parse(localStorage.getItem(cartKey) ?? '{}').lines ?? [],
    hydrated: () => all('form[data-sf-hydrated]').length > 0 && all('main').length === 1,
    drain: () => {
      for (const [observer, take] of observers) for (const entry of observer.takeRecords()) take(entry);
      const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      const durations = [...interactions.values()];
      const result: Vitals = {
        docAt: performance.timeOrigin,
        ttfbMs: navigation && navigation.responseStart > 0 ? Math.round(navigation.responseStart) : null,
        lcpMs: lcp === null ? null : Math.round(lcp),
        cls: Math.round(cls * 10_000) / 10_000,
        longTasks: {
          count: tasks.length,
          totalMs: Math.round(tasks.reduce((sum, ms) => sum + ms, 0)),
          maxMs: Math.round(Math.max(0, ...tasks)),
        },
        interaction: { count: durations.length, maxMs: Math.round(Math.max(0, ...durations)) },
      };
      [cls, tasks, interactions] = [0, [], new Map()];
      return result;
    },
  };
  window.akrosProbe = probe;
  window.addEventListener(
    'click',
    ({ target }) => {
      const link =
        target && 'closest' in target && typeof target.closest === 'function'
          ? target.closest('[data-variant-detail-link]')
          : null;
      probe.clicked = { at: probe.now(), variant: link?.getAttribute('data-variant-detail-link') ?? null };
    },
    { capture: true },
  );
}

/** Files and refused third parties are only counted; every other request has a record and a trace of its own. */
const isCounted = (kind: string) => kind === 'static' || kind === 'external';

interface Sent {
  op: string;
  kind: string;
  page: string;
  method: string;
  at: number;
  t: number;
  headersMs?: number;
  status?: number;
  cache: string;
  shopCache?: string;
  traceId?: string;
}

export class Tab {
  readonly page: Page;
  /** The operation that new requests belong to, so that a late answer is charged to whoever asked. */
  op = 'start';
  /** Cart quotes by the operation that sent them. */
  readonly quotes = new Map<string, number>();
  pageErrors = 0;
  private readonly answers: Response[] = [];
  private readonly refused = new Map<string, number>();
  private readonly statics = new Map<string, { count: number; fromCache: number; bytes: number; failed: number }>();
  private readonly sent = new Map<string, Sent>();
  private readonly traces = new Traces();
  private readonly emit: Emit;
  private readonly mobile: boolean;
  private violation: string | undefined;
  private closing = false;

  private constructor(page: Page, emit: Emit, mobile: boolean) {
    this.page = page;
    this.emit = emit;
    this.mobile = mobile;
  }

  /** The guard is in place before the tab opens its first address. */
  static async open(context: BrowserContext, items: readonly string[], mobile: boolean, emit: Emit): Promise<Tab> {
    const page = await context.newPage();
    const tab = new Tab(page, emit, mobile);
    try {
      page.setDefaultTimeout(STEP_TIMEOUT_MS);
      page.on('pageerror', () => {
        tab.pageErrors += 1;
      });
      // The guard covers this tab alone, so nothing else may talk to the network. The fence below refuses these before
      // they start; should one get past it, the journey ends here.
      page.on('popup', () => tab.violate('another tab'));
      page.on('worker', () => tab.violate('a worker'));
      page.on('websocket', () => tab.violate('a socket'));
      page.on('dialog', () => tab.violate('a browser dialog'));
      page.on('response', (response) => {
        if (response.request().method() === 'POST' && response.url() === `${SHOP}${QUOTE_PATH}`)
          tab.answers.push(response);
      });
      const cdp = await context.newCDPSession(page);
      cdp.on('close', () => {
        if (!tab.closing) tab.violate('the guard went away');
      });
      await tab.guard(cdp, items);
      await tab.watch(cdp);
      await page.exposeBinding('akrosRefuse', (_source, what: unknown) =>
        tab.violate(FENCED.find((word) => word === what) ?? 'an unknown call'),
      );
      await page.addInitScript(installFence);
      await page.addInitScript(installProbe, CART_KEY);
      return tab;
    } catch (error) {
      await tab.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.page.close().catch(() => undefined);
  }

  private violate(reason: string): void {
    this.violation ??= reason;
    void this.close();
  }

  /**
   * Playwright's own routing switches the browser cache off, which would falsify every repeat visit. Pausing requests
   * over CDP leaves the cache alone. Every type is paused: a picture or a script can carry any address, too.
   */
  private async guard(cdp: CDPSession, items: readonly string[]): Promise<void> {
    cdp.on('Fetch.requestPaused', ({ requestId, networkId, request, resourceType }) => {
      const verdict = judge({ ...request, type: resourceType, body: request.postData }, items);
      if (verdict.allow) {
        const isTraced = !isCounted(kindOf(request.url, request.method, resourceType, request.headers));
        const { traceId, traceparent } = newTrace();
        if (isTraced && networkId !== undefined) this.traces.paused(networkId, request, traceId);
        // CDP drops replaced headers at a redirect and pauses the next hop again, so each hop gets a trace of its own.
        const change = isTraced ? { headers: withTrace(request.headers, traceparent) } : {};
        // A request the page gave up meanwhile can no longer be continued, and need not be.
        cdp.send('Fetch.continueRequest', { requestId, ...change }).catch(() => undefined);
        return;
      }
      this.refused.set(verdict.reason, (this.refused.get(verdict.reason) ?? 0) + 1);
      cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => undefined);
      if (verdict.stop) this.violate(verdict.reason);
    });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  }

  private async watch(cdp: CDPSession): Promise<void> {
    const finish = (id: string, t: number, outcome: string, bytes: number) => {
      if (outcome !== 'redirected') this.traces.end(id);
      const sent = this.sent.get(id);
      if (!sent) return;
      this.sent.delete(id);
      if (isCounted(sent.kind)) {
        const sum = this.statics.get(sent.op) ?? { count: 0, fromCache: 0, bytes: 0, failed: 0 };
        sum.count += 1;
        sum.fromCache += sent.cache === 'network' ? 0 : 1;
        sum.bytes += bytes;
        sum.failed += outcome === 'done' ? 0 : 1;
        this.statics.set(sent.op, sum);
        return;
      }
      const { t: started, at, ...known } = sent;
      this.emit({ type: 'request', ...known, at: utc(at), ms: Math.round((t - started) * 1000), bytes, outcome });
    };
    cdp.on('Network.requestWillBeSent', ({ requestId, request, type, timestamp, wallTime, redirectResponse }) => {
      if (!request.url.startsWith('http')) return;
      const previous = this.sent.get(requestId);
      if (previous && redirectResponse) {
        previous.status = redirectResponse.status;
        finish(requestId, timestamp, 'redirected', redirectResponse.encodedDataLength);
      }
      const kind = kindOf(request.url, request.method, type ?? 'Other', request.headers);
      if (kind === 'quote') this.quotes.set(this.op, (this.quotes.get(this.op) ?? 0) + 1);
      const sent: Sent = {
        op: this.op,
        kind,
        page: kind === 'external' ? 'other' : pageOf(request.url),
        method: request.method,
        at: wallTime * 1000,
        t: timestamp,
        cache: 'network',
      };
      this.sent.set(requestId, sent);
      this.traces.sent(requestId, request, sent);
    });
    cdp.on('Network.requestServedFromCache', ({ requestId }) => {
      const sent = this.sent.get(requestId);
      if (sent) sent.cache = 'memory';
    });
    cdp.on('Network.responseReceived', ({ requestId, response, timestamp }) => {
      const sent = this.sent.get(requestId);
      if (!sent) return;
      sent.headersMs = Math.round((timestamp - sent.t) * 1000);
      sent.status = response.status;
      if (response.fromDiskCache) sent.cache = 'disk';
      else if (response.fromPrefetchCache) sent.cache = 'prefetch';
      const shared = Object.entries(response.headers).find(([name]) => name.toLowerCase() === 'x-nextjs-cache')?.[1];
      if (shared !== undefined && /^[A-Z]{3,12}$/u.test(shared)) sent.shopCache = shared;
    });
    cdp.on('Network.loadingFinished', ({ requestId, timestamp, encodedDataLength }) =>
      finish(requestId, timestamp, 'done', encodedDataLength),
    );
    cdp.on('Network.loadingFailed', ({ requestId, timestamp, canceled, blockedReason }) => {
      const failure = canceled ? 'canceled' : 'failed';
      finish(requestId, timestamp, blockedReason === undefined ? failure : 'refused', 0);
    });
    await cdp.send('Network.enable');
    if (!this.mobile) return;
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 150,
      downloadThroughput: 200_000,
      uploadThroughput: 93_750,
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  }

  /** What was still open, refused or served besides the single request records. */
  settle(): Record<string, unknown> {
    for (const { t: _t, at, ...known } of this.sent.values())
      if (!isCounted(known.kind))
        this.emit({ type: 'request', ...known, at: utc(at), ms: null, outcome: 'unfinished' });
    this.sent.clear();
    this.traces.clear();
    return {
      quotes: Object.fromEntries(this.quotes),
      static: Object.fromEntries(this.statics),
      refused: Object.fromEntries(this.refused),
      pageErrors: this.pageErrors,
    };
  }

  /** Puts a browser or driver failure into our own words. */
  failure(error: unknown): Stop {
    if (this.violation !== undefined) return new Stop('guard', this.violation);
    if (Stop.is(error)) return error;
    if (this.page.isClosed()) return new Stop('closed', 'the tab was closed');
    return isNativeError(error) && error.name === 'TimeoutError'
      ? new Stop('timeout', 'a control could not be used')
      : new Stop('driver', 'the browser refused a step');
  }

  /**
   * Asks the page until `look` is satisfied or the time is up (null). Functions travel as source, so they may use only
   * their argument and `window.akrosProbe`. The time they name is the page's own, without the way back to us.
   */
  async poll<Arg, Seen>(look: (arg: Arg) => Seen | false, arg: Arg, timeoutMs: number): Promise<Seen | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const source = `(async (look, arg, ms) => {
        const end = performance.now() + ms;
        for (;;) {
          const seen = window.akrosProbe ? look(arg) : false;
          if (seen !== false) return { seen };
          if (performance.now() > end) return null;
          await new Promise((next) => setTimeout(next, 16));
        }
      })(${look.toString()}, ${JSON.stringify(arg)}, ${deadline - Date.now()})`;
      try {
        const answer = (await this.page.evaluate(source)) as { seen: Seen } | null;
        return answer === null ? null : answer.seen;
      } catch (error) {
        // The document was replaced while it was being asked; the next one is asked the same.
        if (this.page.isClosed() || !isNativeError(error) || !/context|navigat/iu.test(error.message)) throw error;
      }
    }
    return null;
  }

  async see<Arg, Seen>(what: string, look: (arg: Arg) => Seen | false, arg: Arg): Promise<Seen> {
    const seen = await this.poll(look, arg, STEP_TIMEOUT_MS);
    if (seen === null) throw new Stop('timeout', what);
    return seen;
  }

  async ask<Arg, Answer>(read: (arg: Arg) => Answer, arg: Arg): Promise<Answer> {
    return (await this.page.evaluate(`(${read.toString()})(${JSON.stringify(arg)})`)) as Answer;
  }

  lines(): Promise<StoredLine[]> {
    return this.ask(() => window.akrosProbe?.lines() ?? [], null);
  }

  async goto(path: string): Promise<void> {
    const response = await this.page.goto(`${SHOP}${path}`, { waitUntil: 'commit' });
    if (response !== null && response.status() !== 200) throw new Stop('http', `status ${response.status()}`);
  }

  /** A finger on the mobile layout, a mouse on the desktop. The driver's wait for a usable control is time that counts. */
  press(target: Locator): Promise<void> {
    return this.mobile ? target.tap() : target.click();
  }

  /** Presses a point at once: no wait, no second look, no second try. */
  pressAt(x: number, y: number): Promise<void> {
    return this.mobile ? this.page.touchscreen.tap(x, y) : this.page.mouse.click(x, y);
  }

  /** The newest answer to a cart quote, with what was asked. */
  async lastQuote(): Promise<{ asked: unknown; answer: unknown }> {
    const response = this.answers.at(-1);
    if (!response || !response.ok()) throw new Stop('check', 'the last quote was answered');
    return { asked: response.request().postDataJSON(), answer: await response.json() };
  }
}
