/**
 * Manual k6 protocol run of the anonymous AKROS journeys A, B and C: one VU, one request at a time, no order.
 *
 *   cd app/e2e/akros
 *   mise x k6@2.4.0 -- k6 run --log-format raw -e AKROS_K6_HOST=ontos-stage-akros.web-revolution.cz manual/k6-guest.ts
 *   ... -e AKROS_K6_JOURNEYS=CBA     other order, or a subset such as B (default ABC, each at most once)
 *
 * Not part of CI, not a load test and not evidence of what a shopper sees. It repeats the storefront's HTTP calls, not
 * its interface. Each JSON line is one request (UTC start, `kind` below) or one finished journey:
 *   document         the browser also loads this page as a document
 *   rsc-as-document  the browser asks for an RSC payload here; this run loads the whole page instead
 *   api              the browser makes the same call
 *   input-only       extra read: the browser already holds this data in the page
 * Steps that stay inside the browser (opening a variant, history back, removing a line, the address form) send nothing.
 * Products, prices and quantities are read live on every run. The cart exists only in this script's memory.
 */
import { check, sleep } from 'k6';
import { randomBytes } from 'k6/crypto';
import exec from 'k6/execution';
import http from 'k6/http';
import type { RefinedResponse } from 'k6/http';
import type { Options } from 'k6/options';

const HOST = 'ontos-stage-akros.web-revolution.cz';
const ORIGIN = `https://${HOST}`;
const SCENARIO = 'akros_manual';
const PAUSE_SECONDS = 1;

type Journey = 'A' | 'B' | 'C';
type Kind = 'document' | 'rsc-as-document' | 'api' | 'input-only';
type Page = RefinedResponse<undefined>;
type Results = Record<string, boolean>;

interface Product {
  slug: string;
  variantId: string;
  sku: string;
}

interface Choice {
  deliveryId: string;
  paymentMethodId: string;
}

// The fields this run reads from the shop's answers. The types prove nothing: `inspect` checks the live values.
interface PriceTier {
  minimumQuantity: number;
  priceMinor: number;
  priceExcludingVatMinor: number;
}

interface SalesStep {
  minimumQuantity: number;
  quantityStep?: number | null;
}

interface LiveVariant extends SalesStep {
  id: string;
  sku: string;
  label?: string;
  unit?: string;
  imageSrc?: string | null;
  customerPrice?: unknown;
  priceMinor: number;
  priceUnavailableReason?: string | null;
  priceTiers: PriceTier[];
  vatRate: number;
  availabilityUnknown?: boolean;
  stockCount: number;
  belowPackage?: { stockOnHand?: number | null } | null;
  packageQuantity?: number | null;
  sourceNetWeight?: number | null;
}

interface LiveProduct {
  id: string;
  slug: string;
  name: string;
  imageAlt?: string | null;
  imageSrc?: string | null;
}

interface Selected {
  product: LiveProduct;
  variant: LiveVariant;
}

interface CartLine extends SalesStep {
  productId: string;
  variantId: string;
  sku: string;
  quantity: number;
  vatRate: number;
}

interface Answers {
  variants: { product: LiveProduct; variants: LiveVariant[]; sessionRefused?: boolean };
  options: {
    paymentMethods: { id: string; priceMinor: number; shippingMethodIds: string[] }[];
    shippingMethods: { id: string; priceMinor: number; fromMinor?: number; pickupBranches: unknown[] }[];
  };
  recommendations: unknown;
  quote: {
    cart: { lines: CartLine[]; version: number };
    totals: {
      netMinor: number;
      totalVatMinor: number;
      totalMinor: number;
      shippingMinor: number | null;
      shippingFromMinor?: number;
      paymentMinor?: number | null;
    };
    priceChanged: boolean;
    canCheckout: boolean;
    belowMinimum?: boolean;
    issues: unknown[];
  };
}
type ApiName = keyof Answers;

interface Run {
  journey: Journey | undefined;
  live: Record<string, Selected>;
  quotes: number;
  requests: number;
}

interface SendInput {
  action: string;
  kind: Kind;
  method?: 'GET' | 'POST';
  path: string;
  headers: Record<string, string>;
  body?: string | null;
  inspect: (response: Page) => Results;
}

interface ApiInput {
  kind?: Kind;
  product?: Product;
  payload?: object;
}

if (__ENV.CI) throw new Error('The manual shopper does not run in CI');
if (__ENV.AKROS_K6_HOST !== HOST) {
  throw new Error(`Live run not confirmed: pass -e AKROS_K6_HOST=${HOST}. No other host is supported.`);
}
const JOURNEYS = __ENV.AKROS_K6_JOURNEYS || 'ABC';
if (!/^[ABC]{1,3}$/.test(JOURNEYS) || new Set(JOURNEYS).size !== JOURNEYS.length) {
  throw new Error('AKROS_K6_JOURNEYS takes A, B and C, each at most once.');
}

export const options = {
  scenarios: {
    [SCENARIO]: { executor: 'shared-iterations', vus: 1, iterations: JOURNEYS.length, maxDuration: '10m' },
  },
  maxRedirects: 0,
  noVUConnectionReuse: true,
  thresholds: { checks: ['rate==1'] },
  // No URL or address in exported metrics.
  systemTags: ['check', 'error_code', 'method', 'name', 'scenario', 'status'],
} satisfies Options;

const PRODUCTS = {
  A: {
    slug: 'kotevni-srouby-do-betonu-an-9003-a4',
    variantId: 'item-10912',
    sku: '10900304120140',
  },
  B: {
    slug: 'vruty-se-zapustnou-hlavou-s-krizovou-drazkou-din-7997-a2',
    variantId: 'item-7904',
    sku: '10799700030016',
  },
  C: {
    slug: 'srouby-se-sestihrannou-hlavou-din-933-a2',
    variantId: 'item-28',
    sku: '10093300120085',
  },
} satisfies Record<Journey, Product>;
const PICKUP = { deliveryId: 'OSOBNI_ODBER', paymentMethodId: 'CASH_AT_STORE' };
const NO_CHOICE = { deliveryId: '', paymentMethodId: '' };

const productPath = ({ slug }: Product) => `/cs/produkt/${slug}`;
const directPath = (product: Product) => `${productPath(product)}?variantDetail=${product.variantId}`;

/** Every page this run may open, with text the right page contains. */
const PAGES = {
  home: ['/cs', '/cs/kategorie/srouby'],
  category: ['/cs/kategorie/srouby', 'category-result-count'],
  subcategory: ['/cs/kategorie/srouby-do-betonu', productPath(PRODUCTS.A)],
  'category-page-2': ['/cs/kategorie/srouby?page=2', 'category-result-count'],
  'product-2': [productPath(PRODUCTS.A), PRODUCTS.A.variantId],
  'product-350': [productPath(PRODUCTS.C), '10093300'],
  'direct-2': [directPath(PRODUCTS.A), PRODUCTS.A.sku],
  // The browser switches to item-5568 without a request, so the page itself must already hold it.
  'direct-47': [directPath(PRODUCTS.B), PRODUCTS.B.sku, 'item-5568'],
  'direct-350': [directPath(PRODUCTS.C), PRODUCTS.C.sku],
  cart: ['/cs/kosik', '<title>Nákupní košík'],
  delivery: ['/cs/kosik/doprava-platba', '<title>Doprava a platba'],
  address: ['/cs/kosik/dodaci-udaje', '<title>Dodací údaje'],
  review: ['/cs/kosik/shrnuti', '<title>Shrnutí objednávky'],
} satisfies Record<string, [path: string, ...texts: string[]]>;
/** The only API calls this run can make. There is no order call, and POST goes to the quote alone. */
const APIS = {
  variants: (product: Product) => `/api/ontos/product-variants/${product.slug}`,
  options: () => '/api/ontos/checkout',
  recommendations: () => '/api/ontos/checkout/recommendations',
  quote: () => '/api/ontos/cart',
};
/** Quote calls of one journey in the browser: additions, cart openings, a quantity change, the methods, the review. */
const QUOTES: Record<Journey, number> = { A: 4, B: 8, C: 5 };
const MAX_REQUESTS = 30;

let run: Run;

const hex = (bytes: number) =>
  Array.from(new Uint8Array(randomBytes(bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('');

const emit = (record: Record<string, unknown>) =>
  console.log(JSON.stringify({ schema: 1, journey: run.journey, ...record }));

const stop: (reason: string) => never = (reason) => {
  return exec.test.abort(`AKROS journey ${run.journey} stopped: ${reason}`);
};

/** Inside `inspect` a missing part fails the request as an unreadable answer. */
const required = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) {
    throw new Error(`Missing ${what}`);
  }
  return value;
};

const cacheState = (response: Page) => {
  const value = response.headers['X-Nextjs-Cache'];
  return value !== undefined && ['HIT', 'MISS', 'STALE', 'PRERENDER', 'REVALIDATED'].includes(value) ? value : null;
};

/**
 * Sends one request and stops the whole run unless every check holds. `inspect` returns named results; only the names
 * reach the output, never a body, an address or an upstream message.
 */
const send = ({ action, kind, method = 'GET', path, headers, body = null, inspect }: SendInput): Page => {
  run.requests += 1;
  if (run.requests > MAX_REQUESTS) {
    stop('request limit reached');
  }
  const trace = hex(16);
  const at = new Date().toISOString();
  const response = http.request<undefined>(method, ORIGIN + path, body, {
    headers: {
      'Accept-Encoding': 'gzip, br',
      'Accept-Language': 'cs-CZ,cs;q=0.9',
      traceparent: `00-${trace}-${hex(8)}-01`,
      ...headers,
    },
    tags: { name: action },
    timeout: '30s',
  });
  let results: Results = { 'status 200': response.status === 200 };
  if (response.status === 200) {
    try {
      results = { ...results, ...inspect(response) };
    } catch {
      results['readable answer'] = false;
    }
  }
  const failed = Object.keys(results).filter((name) => results[name] !== true);
  check(response, { [`${run.journey} ${action}`]: () => failed.length === 0 });
  emit({
    at,
    action,
    kind,
    plannedJourneys: JOURNEYS,
    method,
    status: response.status,
    errorCode: response.error_code || null,
    connectMs: Math.round(response.timings.connecting + response.timings.tls_handshaking),
    ttfbMs: Math.round(response.timings.waiting),
    ms: Math.round(response.timings.duration),
    protocol: response.proto,
    cache: cacheState(response),
    trace,
    ok: failed.length === 0,
    failed,
  });
  if (failed.length > 0) {
    stop(`${action}: ${failed.join(', ')}`);
  }
  sleep(PAUSE_SECONDS);
  return response;
};

const openPath = (action: string, kind: Kind, path: string, texts: readonly string[]) =>
  send({
    action,
    kind,
    path,
    headers: { Accept: 'text/html' },
    inspect: (response) => {
      const body = required(response.body ?? undefined, 'page');
      return {
        'complete page': body.includes('</html>'),
        'anonymous visitor': body.includes('data-sf-guest='),
        'expected content': texts.every((text) => body.includes(text)),
      };
    },
  });

const page = (name: keyof typeof PAGES, kind: Kind = 'rsc-as-document') => {
  const [path, ...texts] = PAGES[name];
  return openPath(name, kind, path, texts);
};

const apiPath = (name: ApiName, product: Product | undefined) =>
  name === 'variants' ? APIS.variants(required(product, 'product')) : APIS[name]();

const answerOf = <N extends ApiName>(response: Page) => {
  const answer: unknown = response.json();
  return answer as Answers[N];
};

const api = <N extends ApiName>(
  action: string,
  name: N,
  inspect: (answer: Answers[N]) => Results,
  { kind = 'api', product, payload }: ApiInput = {},
): Answers[N] => {
  const response = send({
    action,
    kind,
    method: payload === undefined ? 'GET' : 'POST',
    path: apiPath(name, product),
    headers: {
      Accept: '*/*',
      'x-akros-market-locale': 'cs',
      ...(payload !== undefined && { 'Content-Type': 'application/json', Origin: ORIGIN }),
    },
    body: payload === undefined ? null : JSON.stringify(payload),
    inspect: (received) => inspect(answerOf<N>(received)),
  });
  return answerOf<N>(response);
};

/** The live product and variant the following quotes are built from and checked against. */
const readVariant = (product: Product, kind: Kind): Selected => {
  const find = (answer: Answers['variants']) =>
    required(
      answer.variants.find(({ id }) => id === product.variantId),
      'variant',
    );
  const answer = api(
    'variants',
    'variants',
    (live) => {
      const variant = find(live);
      return {
        'expected product': live.product.slug === product.slug,
        'expected variant': variant.sku === product.sku,
        'anonymous price': variant.customerPrice === undefined && live.sessionRefused !== true,
        'can be ordered':
          variant.priceMinor > 0 &&
          !variant.priceUnavailableReason &&
          variant.availabilityUnknown !== true &&
          Number.isFinite(variant.stockCount) &&
          variant.minimumQuantity > 0,
        'net price and VAT known':
          Number.isInteger(variant.vatRate) &&
          variant.priceTiers.some(({ priceMinor }) => priceMinor === variant.priceMinor),
      };
    },
    { kind, product },
  );
  const selected = { product: answer.product, variant: find(answer) };
  run.live[product.variantId] = selected;
  return selected;
};

const SCALE = 1_000_000;
const units = (quantity: number) => Math.round(quantity * SCALE);
const stepOf = ({ minimumQuantity, quantityStep }: SalesStep) => quantityStep ?? minimumQuantity;

/** „Koupit“: the smallest quantity that is a whole number of sales steps. */
const minimumOrder = (variant: LiveVariant) => {
  const step = units(stepOf(variant));
  return (Math.ceil(units(variant.minimumQuantity) / step) * step) / SCALE;
};

/** „Koupit celé“: the fewest whole packages that also meet the minimum and the sales step. */
const packageOrder = (variant: LiveVariant) => {
  const step = units(stepOf(variant));
  const pack = units(variant.packageQuantity ?? variant.minimumQuantity);
  let [divisor, rest] = [step, pack];
  while (rest !== 0) {
    [divisor, rest] = [rest, divisor % rest];
  }
  const packages = step / divisor;
  const count = Math.max(1, Math.ceil(units(variant.minimumQuantity) / pack / packages)) * packages;
  return (count * pack) / SCALE;
};

const tierFor = ({ priceTiers }: LiveVariant, quantity: number) =>
  priceTiers
    .filter(({ minimumQuantity }) => minimumQuantity <= quantity)
    .sort((left, right) => right.minimumQuantity - left.minimumQuantity)[0];

/** The line the product page sends when the shopper buys: the storefront's own snapshot, without undefined fields. */
const newLine = ({ product, variant }: Selected, quantity: number) => {
  const base = variant.priceTiers.find(({ priceMinor }) => priceMinor === variant.priceMinor);
  const tier = required(tierFor(variant, quantity) ?? base, 'price tier');
  return {
    imageAlt: product.imageAlt,
    imageSrc: variant.imageSrc ?? product.imageSrc,
    minimumQuantity: variant.minimumQuantity,
    quantityStep: variant.quantityStep,
    stockCount: variant.belowPackage?.stockOnHand ?? variant.stockCount,
    name: product.name,
    priceExcludingVatMinor: tier.priceExcludingVatMinor,
    priceMinor: tier.priceMinor,
    productId: product.id,
    sku: variant.sku,
    slug: product.slug,
    unit: variant.unit,
    variantId: variant.id,
    variantLabel: variant.label,
    vatRate: variant.vatRate,
    unitWeightKg: variant.sourceNetWeight || undefined,
    quantity,
  };
};

/** Goods by the order rule: net per line, then VAT once per rate, rounded half up. */
const goodsTotals = (lines: readonly CartLine[]) => {
  const rates = new Map<number, number>();
  for (const { variantId, quantity } of lines) {
    const { variant } = required(run.live[variantId], 'live variant');
    const net = Math.round(quantity * required(tierFor(variant, quantity), 'price tier').priceExcludingVatMinor);
    rates.set(variant.vatRate, (rates.get(variant.vatRate) ?? 0) + net);
  }
  let netMinor = 0;
  let vatMinor = 0;
  for (const [rate, net] of rates) {
    netMinor += net;
    vatMinor += Math.floor((net * rate * 2 + 100) / 200);
  }
  return { netMinor, vatMinor };
};

/** Asks the shop to verify the cart; nothing is stored. Returns the cart the shop answered with. */
const quote = (action: string, lines: readonly CartLine[], choice?: Choice) => {
  run.quotes += 1;
  const cart = { lines, version: 3 };
  const answer = api(
    action,
    'quote',
    (result) => {
      const expected = goodsTotals(lines);
      const { totals } = result;
      const chosen = choice !== undefined && choice.deliveryId !== '';
      return {
        'same lines':
          result.cart.version === 3 &&
          result.cart.lines.length === lines.length &&
          lines.every((line) =>
            result.cart.lines.some(
              (shown) =>
                shown.productId === line.productId &&
                shown.variantId === line.variantId &&
                shown.sku === line.sku &&
                shown.quantity === line.quantity &&
                shown.vatRate === required(run.live[line.variantId], 'live variant').variant.vatRate,
            ),
          ),
        'price unchanged': result.priceChanged === false,
        // One inexpensive line may stay below the order minimum while the shopper is still adding goods.
        'can continue':
          (result.canCheckout === true && result.issues.length === 0) ||
          (choice === undefined && result.belowMinimum === true),
        'net goods total': totals.netMinor === expected.netMinor,
        'VAT total': totals.totalVatMinor === expected.vatMinor,
        'gross total': totals.totalMinor === expected.netMinor + expected.vatMinor,
        'no delivery or payment charge':
          totals.shippingMinor === (chosen ? 0 : null) &&
          (totals.paymentMinor ?? 0) === 0 &&
          totals.shippingFromMinor === undefined,
      };
    },
    { payload: { cart, ...choice } },
  );
  return answer.cart.lines;
};

const add = (action: string, lines: readonly CartLine[], selected: Selected, quantity: number) =>
  quote(action, [...lines, newLine(selected, quantity)]);

/** Opening the cart reads the delivery offer, verifies the cart, then reads the recommendations. */
const openCart = (action: string, lines: readonly CartLine[]) => {
  page('cart', 'document');
  api('checkout-options', 'options', ({ paymentMethods, shippingMethods }) => {
    const pickup = required(
      shippingMethods.find(({ id }) => id === PICKUP.deliveryId),
      'pickup',
    );
    const cash = required(
      paymentMethods.find(({ id }) => id === PICKUP.paymentMethodId),
      'cash payment',
    );
    return {
      'free pickup with a branch':
        pickup.priceMinor === 0 && pickup.fromMinor === undefined && pickup.pickupBranches.length > 0,
      'free cash payment at pickup': cash.priceMinor === 0 && cash.shippingMethodIds.includes(PICKUP.deliveryId),
    };
  });
  const verified = quote(action, lines, NO_CHOICE);
  api('recommendations', 'recommendations', (cards) => ({ 'list of products': Array.isArray(cards) }));
  return verified;
};

/** Pickup and cash, the address page and the review. The order button is where this run ends. */
const checkout = (lines: readonly CartLine[]) => {
  page('delivery');
  const verified = quote('quote-pickup-cash', lines, PICKUP);
  page('address');
  page('review');
  quote('quote-review', verified, PICKUP);
};

const journeyA = () => {
  page('home', 'document');
  page('category');
  page('subcategory');
  page('product-2');
  page('product-2');
  const selected = readVariant(PRODUCTS.A, 'input-only');
  const lines = add('add', [], selected, minimumOrder(selected.variant));
  checkout(openCart('quote-cart', lines));
};

const journeyB = () => {
  page('direct-47', 'document');
  const selected = readVariant(PRODUCTS.B, 'input-only');
  const quantity = packageOrder(selected.variant);
  let lines = openCart('quote-cart', add('add', [], selected, quantity));
  const increased = lines.map((line) => ({
    ...line,
    quantity: (units(line.quantity) + units(stepOf(line))) / SCALE,
  }));
  lines = quote('quote-quantity', increased, NO_CHOICE);
  openCart('quote-reload', lines);
  // Removing the only line is local and leaves nothing to verify.
  page('direct-47', 'document');
  lines = add('add-again', [], selected, quantity);
  checkout(openCart('quote-cart-final', lines));
};

const journeyC = () => {
  page('home', 'document');
  page('category');
  const { body } = page('category-page-2');
  const comparison = /href="(\/cs\/produkt\/[a-z0-9-]+)"/.exec(body ?? '')?.[1];
  if (comparison === undefined) {
    stop('category-page-2: no product to compare');
  }
  openPath('comparison', 'rsc-as-document', comparison, ['sf-product-actions']);
  page('home', 'document');
  page('product-350');
  // Filtering the long table makes the browser read every variant.
  const selected = readVariant(PRODUCTS.C, 'api');
  let lines = add('add', [], selected, minimumOrder(selected.variant));
  page('home', 'document');
  page('direct-350', 'document');
  page('direct-2', 'document');
  const second = readVariant(PRODUCTS.A, 'input-only');
  lines = add('add-second', lines, second, minimumOrder(second.variant));
  checkout(openCart('quote-cart', lines));
};

export default function guest() {
  const planned = JOURNEYS[exec.scenario.iterationInTest];
  const journey = planned === 'A' || planned === 'B' || planned === 'C' ? planned : undefined;
  run = { journey, live: {}, quotes: 0, requests: 0 };
  // Command-line --vus, --iterations, --duration and --stage replace the scenario above; refuse them before any request.
  if (exec.scenario.name !== SCENARIO || journey === undefined) {
    stop('load options are not supported');
  }
  const at = new Date().toISOString();
  ({ A: journeyA, B: journeyB, C: journeyC })[journey]();
  const ok = check(run, { [`${journey} quote count`]: ({ quotes }) => quotes === QUOTES[journey] });
  emit({
    at,
    endedAt: new Date().toISOString(),
    action: 'journey',
    requests: run.requests,
    quotes: run.quotes,
    ok,
  });
  if (!ok) {
    stop('unexpected number of quotes');
  }
}
