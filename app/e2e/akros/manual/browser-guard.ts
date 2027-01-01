/**
 * What the manual shopper may send. Everything else is refused before it leaves the browser. Pure rules, no browser.
 * The only POST is the cart quote: the shop answers it with prices and stores nothing. No order call is listed anywhere.
 */
import { STABLE_SHOP_URL } from '../lib/env.ts';

export const SHOP = new URL(STABLE_SHOP_URL).origin;
export const QUOTE_PATH = '/api/ontos/cart';
export const PICKUP = { deliveryId: 'OSOBNI_ODBER', paymentMethodId: 'CASH_AT_STORE' } as const;

/** The pages a journey opens, and nothing that belongs to an account or a placed order. */
const PAGES =
  /^\/cs(?:\/kategorie\/[a-z0-9-]+|\/produkt\/[a-z0-9-]+|\/kosik(?:\/(?:doprava-platba|dodaci-udaje|shrnuti))?)?$/u;
/** Reads the anonymous pages make themselves. */
const READS =
  /^\/api\/(?:address-suggestions|ontos\/(?:account|checkout|checkout\/recommendations|product-variants\/[a-z0-9-]+))$/u;
/** Only a script's own call may reach the API. A picture, script tag or beacon with such an address is a disguise. */
const CALLS = new Set(['Fetch', 'XHR']);
/** Every address the shop's proxy or its handlers may take for an API, with or without the language. */
const API = /^(?:\/cs)?\/(?:api|commerce-customer-context-api)(?:\/|$)/iu;
const FILES =
  /^\/(?:_next\/static\/.+|(?:novinky-z-erp\/)?obrazky\/.+|(?:akros|sroubshop|storefront)\/.+|favicon\.ico)$/u;
const EDGE_SCRIPTS = /^\/cdn-cgi\/(?:scripts|challenge-platform)\/.+\.js$/u;
const MAX_QUANTITY = 10_000;

/** A second line of defence for what no tab's guard sees: the browser can find no host but the shop. */
export const BROWSER_ARGS = [`--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE ${new URL(SHOP).hostname}`];

export interface Ask {
  method: string;
  url: string;
  /** The browser's own resource type, e.g. `Document` or `Fetch`. */
  type: string;
  headers: Readonly<Record<string, string>>;
  body?: string;
}

/** `stop`: the request is also proof that the run left its path, so the journey ends. */
export type Verdict = { allow: true } | { allow: false; stop: boolean; reason: string };

const refuse = (reason: string, stop = true): Verdict => ({ allow: false, reason, stop });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isOwnLine = (line: unknown, items: readonly string[]): boolean =>
  isRecord(line) &&
  typeof line.variantId === 'string' &&
  items.includes(line.variantId) &&
  line.cut === undefined &&
  typeof line.quantity === 'number' &&
  line.quantity > 0 &&
  line.quantity <= MAX_QUANTITY;

/** A quote of this journey's own goods with no delivery yet, or with free pickup and cash. */
export function isOwnQuote(body: string | undefined, items: readonly string[]): boolean {
  let scope: unknown;
  try {
    scope = JSON.parse(body ?? '');
  } catch {
    return false;
  }
  if (!isRecord(scope) || !isRecord(scope.cart)) return false;
  const { cart, deliveryId = '', paymentMethodId = '', ...rest } = scope;
  const { lines, version, ...extra } = cart as Record<string, unknown>;
  return (
    Object.keys(rest).length === 0 &&
    Object.keys(extra).length === 0 &&
    version === 3 &&
    Array.isArray(lines) &&
    lines.length > 0 &&
    lines.every((line) => isOwnLine(line, items)) &&
    new Set(lines.map((line) => line.variantId)).size === lines.length &&
    (deliveryId === '' || deliveryId === PICKUP.deliveryId) &&
    (paymentMethodId === '' || paymentMethodId === PICKUP.paymentMethodId)
  );
}

/** False when a server could read the path differently from us. */
function isPlain(pathname: string): boolean {
  try {
    const path = decodeURIComponent(pathname);
    return !/\\|\/\/|%|\/\.{1,2}(?:\/|$)/u.test(path) && API.test(path) === API.test(pathname);
  } catch {
    return false;
  }
}

/** The image service fetches the address it is given, so that has to be a file too. Other hosts are its own list. */
function isPicture({ pathname, searchParams }: URL): boolean {
  const sources = searchParams.getAll('url');
  if (pathname !== '/_next/image' || sources.length !== 1) return false;
  try {
    const source = new URL(sources[0] ?? '', SHOP);
    if (source.username || source.password) return false;
    if (source.origin === SHOP) return isPlain(source.pathname) && FILES.test(source.pathname);
    return source.origin === 'https://www.akros.cz' && source.pathname.startsWith('/data/') && isPlain(source.pathname);
  } catch {
    return false;
  }
}

function judgeRead(target: URL, type: string): Verdict {
  const { pathname } = target;
  if (type === 'Document') return PAGES.test(pathname) ? { allow: true } : refuse('page outside the journey');
  if (API.test(pathname)) {
    if (!CALLS.has(type)) return refuse('disguised API request');
    return READS.test(pathname) ? { allow: true } : refuse('API read not listed');
  }
  const isListed =
    FILES.test(pathname) ||
    isPicture(target) ||
    (type === 'Script' && EDGE_SCRIPTS.test(pathname)) ||
    (PAGES.test(pathname) && (CALLS.has(type) || type === 'Prefetch'));
  return isListed ? { allow: true } : refuse('read not listed', false);
}

export function judge({ method, url, type, headers, body }: Ask, items: readonly string[]): Verdict {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return refuse('unreadable address');
  }
  // Content the page already holds; no network is involved.
  if (['blob:', 'data:'].includes(target.protocol) && type !== 'Document') return { allow: true };
  // Third parties get nothing. Leaving the shop altogether ends the journey.
  if (target.origin !== SHOP) return refuse('other origin', type === 'Document');
  if (target.username !== '' || target.password !== '') return refuse('address with a login');
  const names = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
  if (names.has('x-akros-customer-cart')) return refuse('signed-in cart');
  const { pathname, search } = target;
  if (!isPlain(pathname)) return refuse('ambiguous address');
  if (method === 'GET' || method === 'HEAD') return judgeRead(target, type);
  // The edge's own page telemetry: refused, but it says nothing about the journey.
  if (pathname.startsWith('/cdn-cgi/')) return refuse('edge telemetry', false);
  if (method !== 'POST' || pathname !== QUOTE_PATH || search !== '') return refuse('write not listed');
  if (!CALLS.has(type)) return refuse('disguised API request');
  return isOwnQuote(body, items) ? { allow: true } : refuse('quote of something else');
}

/** A closed word for a request, so that no address, slug, query or address text reaches the output. */
export function kindOf(url: string, method: string, type: string, headers: Readonly<Record<string, string>>): string {
  const { origin, pathname, searchParams } = new URL(url);
  if (origin !== SHOP) return 'external';
  if (pathname === QUOTE_PATH && method === 'POST') return 'quote';
  if (pathname.startsWith('/api/ontos/product-variants/')) return 'variants';
  if (pathname === '/api/ontos/checkout/recommendations') return 'recommendations';
  if (pathname === '/api/ontos/checkout') return 'checkout-options';
  if (pathname === '/api/ontos/account') return 'session';
  if (pathname === '/api/address-suggestions') return 'address-suggestions';
  if (pathname.startsWith('/api/')) return 'other-api';
  if (type === 'Document') return 'document';
  const names = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
  // A redirect may drop the query, but the header stays.
  if (searchParams.has('_rsc') || names.has('rsc')) return names.has('next-router-prefetch') ? 'rsc-prefetch' : 'rsc';
  return 'static';
}

/** The page a request was for, as a closed word. */
export function pageOf(url: string): string {
  const { pathname } = new URL(url);
  if (pathname === '/cs') return 'home';
  if (pathname.startsWith('/cs/kategorie/')) return 'category';
  if (pathname.startsWith('/cs/produkt/')) return 'product';
  const steps: Record<string, string> = {
    '/cs/kosik': 'cart',
    '/cs/kosik/dodaci-udaje': 'address',
    '/cs/kosik/doprava-platba': 'delivery',
    '/cs/kosik/shrnuti': 'review',
  };
  return steps[pathname] ?? 'other';
}

export interface Options {
  layout: 'desktop' | 'mobile';
  paths: PathId[];
  passes: 1 | 2;
  region: string;
}
export type PathId = 'A' | 'B' | 'C';

/** Every live run is asked for by name; nothing is assumed from the environment. */
export function optionsOf(values: Record<string, string | undefined>, isCi: boolean): Options {
  if (isCi) throw new Error('The manual shopper does not run in CI');
  const { target, layout, paths = 'ABC', passes = '1', region } = values;
  const { host } = new URL(SHOP);
  if (target !== host) throw new Error(`Live run not confirmed: pass --target=${host}. No other target is supported`);
  if (layout !== 'desktop' && layout !== 'mobile') throw new Error('--layout must be desktop or mobile');
  if (!/^[ABC]{1,3}$/u.test(paths) || new Set(paths).size !== paths.length)
    throw new Error('--paths takes A, B and C, each at most once');
  if (passes !== '1' && passes !== '2') throw new Error('--passes must be 1 or 2');
  if (region === undefined || !/^[a-z0-9-]{2,24}$/u.test(region))
    throw new Error('--region must name where this runs, e.g. prague-office');
  return { layout, passes: passes === '1' ? 1 : 2, paths: [...paths] as PathId[], region };
}
