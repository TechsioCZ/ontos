import { stripVTControlCharacters } from 'node:util';

const contextOwner = 'commerce-customer-context';
const marketOwner = 'commerce-market-catalog';
const edgeOwner = 'commerce-storefront-api';
const routes = [
  ['storefront-registry', 'commerce.storefront-registry.api.current-storefront-application', 'Registry'],
  [contextOwner, 'commerce.customer-context.api.issue-storefront-discovery-proof', 'Proof'],
  ['commerce-search', 'commerce.search.api.storefront-product-search', 'Search'],
  ['pricing', 'commerce.pricing.api.current-pricing-alternatives', 'Pricing'],
  [contextOwner, 'commerce.customer-context.api.storefront-purchasing-context', 'Context'],
  [contextOwner, 'commerce.customer-context.api.pricing-purchase-context-verification', 'PurchaseVerify'],
  [contextOwner, 'commerce.customer-context.api.customer-price-group-resolution', 'PriceGroups'],
  [marketOwner, 'commerce.market-catalog.api.resolve-commerce-market', 'Market'],
  [marketOwner, 'commerce.market-catalog.api.pricing-current-market-evidence', 'PricingMarket'],
  [marketOwner, 'commerce.market-catalog.api.verify-market-eligibility-v1', 'MarketVerify'],
  [contextOwner, 'commerce.customer-context.api.signed-in-storefront-discovery-context', 'Admission'],
  ['assortment', 'commerce.assortment.api.discovery-disclosure', 'Disclosure'],
  ['catalog', 'commerce.catalog.api.catalog-retail-search-pricing', 'Roster'],
  ['catalog', 'commerce.catalog.api.pricing-purpose-equivalence', 'Equivalence'],
  ['catalog', 'commerce.catalog.api.quantity-basis-compatibility', 'Quantity'],
  ['availability', 'commerce.availability.api.current-availability-set', 'Stock'],
  ['catalog', 'commerce.catalog.api.selection-stock-meaning', 'StockMeaning'],
  ['inventory', 'commerce.inventory.api.inventory-backend-configuration-current', 'Backend'],
  ['inventory', 'commerce.inventory.api.catalog-to-stock-binding-resolution', 'Binding'],
  ['inventory', 'commerce.inventory.api.current-relevant-stock-position-set', 'Positions'],
  ['inventory', 'commerce.inventory.api.current-stock-evidence-for-availability', 'StockEvidence'],
  ['inventory', 'commerce.inventory.api.stock-sharing-eligibility-resolution', 'Sharing'],
  ['assortment', 'commerce.assortment.api.storefront-purchase-eligibility', 'Eligibility'],
] as const;
export const discoveryFailureOwners = new Set<string>([edgeOwner, ...routes.map(([owner]) => owner)]);
const boundaries = [
  'delegation_cutoff',
  'execution_cutoff',
  'delegation_failed',
  'execution_failed',
  'answer_withheld',
  'answer_expired',
  'answer_mismatch',
  'window_expired',
];

// Only a governed terminal carries both the route and correlation. The child's owner-read and
// Sent HTTP response lines do not; adjacency, even in a single process, is not a join key.
// Budget 512 owner reads per process at 512 characters per terminal + HTTP pair
// (the INFO terminal alone is ~180), well beyond the 30-product fixture and its two
// Search passes. Verbose failures or background traffic can exhaust this, not erase it silently.
const limit = 512 * 512;
const tail = (source: string | undefined) => {
  if (source === undefined) {
    return { incomplete: true, text: '' };
  }
  const clipped = source.length > limit;
  const suffix = source.slice(-limit);
  const start = clipped ? suffix.indexOf('\n') + 1 : 0;
  const end = suffix.lastIndexOf('\n') + 1;
  return { incomplete: clipped || end !== suffix.length, text: stripVTControlCharacters(suffix.slice(start, end)) };
};

const records = function* records(text: string, correlation: string) {
  for (const [entry] of text.matchAll(/^\[\d\d:\d\d:\d\d\.\d{3}\] [^\n]*(?:\n[ \t}][^\n]*)*/gmu)) {
    const header =
      /^\[(?<hours>[01]\d|2[0-3]):(?<minutes>[0-5]\d):(?<seconds>[0-5]\d)\.(?<millis>\d{3})\] (?:INFO|WARN|ERROR) \(#\d+\)(?: http\.span=(?<span>\d+)ms)?: /u.exec(
        entry,
      );
    if (header) {
      const body = entry.slice(header[0].length).trim();
      if (
        !body.endsWith('}') ||
        /(?:^|[,{])\s*correlationId: '(?<id>[^']+)'(?=,|\s*\})/u.exec(body)?.[1] !== correlation ||
        body.indexOf('correlationId:') !== body.lastIndexOf('correlationId:')
      ) {
        continue;
      }
      const at = ((Number(header[1]) * 60 + Number(header[2])) * 60 + Number(header[3])) * 1000 + Number(header[4]);
      const span = Number(header[5]);
      yield { at, body, span: span <= 60_000 ? span : undefined };
    }
  }
};

interface Sample {
  readonly order: number;
  readonly text: string;
}
interface Calls {
  count: number;
  first: Sample;
  last: Sample;
  second?: Sample;
}
const observe = (calls: Calls | undefined, sample: Sample): Calls => {
  if (!calls) {
    return { count: 1, first: sample, last: sample };
  }
  calls.count = Math.min(256, calls.count + 1);
  if (sample.order < calls.first.order) {
    calls.second = calls.first;
    calls.first = sample;
  } else if (!calls.second || sample.order < calls.second.order) {
    calls.second = sample;
  }
  if (sample.order >= calls.last.order) {
    calls.last = sample;
  }
  return calls;
};

const edgeEvidence = (transcripts: ReadonlyMap<string, string>, correlation: string) => {
  const edge = tail(transcripts.get(edgeOwner));
  const observed = new Set<string>();
  let request: { at: number; body: string } | undefined;
  for (const record of records(edge.text, correlation)) {
    const { body } = record;
    if (
      body.startsWith('Commerce storefront pricing failure {') &&
      body.indexOf('pricingBoundary:') === body.lastIndexOf('pricingBoundary:')
    ) {
      const name = /[,{]\s*pricingBoundary: '(?<boundary>[^']+)'(?=,|\s*\})/u.exec(body)?.[1];
      if (name !== undefined && boundaries.includes(name)) {
        observed.add(name);
      }
    }
    if (!request && body.startsWith('Commerce storefront request {') && body.includes("routeKey: 'search.list'")) {
      request = record;
    }
  }
  const requestBody = request?.body ?? '';
  const attempts = /\bownersCalled: \[(?<owners>[^\]]*)\]/u.exec(requestBody)?.[1];
  const latency = Number(/\blatencyMillis: (?<latency>\d+)(?=,|\s*\})/u.exec(requestBody)?.[1]);
  const start = request && latency <= 60_000 ? request.at - latency : undefined;
  const summary = [
    `pricing boundary: ${boundaries.filter((name) => observed.has(name)).join('/') || (edge.incomplete ? 'unknown' : 'not observed')}${edge.incomplete ? ' (incomplete)' : ''}`,
  ];
  return { attempts, incomplete: edge.incomplete, latency, start, summary };
};
const terminalEvidence = (
  transcripts: ReadonlyMap<string, string>,
  correlation: string,
  { latency, start }: ReturnType<typeof edgeEvidence>,
) => {
  const calls = new Map<string, Calls>();
  const incomplete = new Set<string>();
  for (const owner of discoveryFailureOwners) {
    if (owner === edgeOwner) {
      continue;
    }
    const log = tail(transcripts.get(owner));
    if (log.incomplete) {
      incomplete.add(owner);
    }
    for (const { at, body, span } of records(log.text, correlation)) {
      const terminal =
        /^A governed Read (?<status>was served|did not succeed) \{[\s\S]*?\breadKey: '(?<key>[\w.-]+)'\s*\} \{\s*correlationId: '[^']+'\s*\}$/u.exec(
          body,
        );
      const key = terminal?.groups?.['key'];
      if (key === undefined || !routes.some(([process, route]) => process === owner && route === key)) {
        continue;
      }
      const end = start === undefined ? undefined : (at - start + 86_400_000) % 86_400_000;
      const offset = end !== undefined && end <= latency ? end : undefined;
      const timing = span === undefined ? '' : ` ${span}ms`;
      const from = span !== undefined && offset !== undefined && span <= offset ? `${offset - span}..` : '';
      const range = offset === undefined ? '' : ` ~@${from}${offset}ms`;
      calls.set(
        key,
        observe(calls.get(key), {
          order: offset ?? Infinity,
          text: `${terminal?.[1] === 'was served' ? 'served' : 'failed'}${timing}${range}`,
        }),
      );
    }
  }
  return { calls, incomplete };
};
export const discoveryFailureSummary = (transcripts: ReadonlyMap<string, string>, correlation: string) => {
  const edge = edgeEvidence(transcripts, correlation);
  const { attempts, summary } = edge;
  const { calls, incomplete } = terminalEvidence(transcripts, correlation, edge);
  for (const [owner, key, label] of routes) {
    const sample = calls.get(key);
    const partial = incomplete.has(owner);
    if (!sample) {
      if (label === 'Pricing' || label === 'Search' || label === 'Stock') {
        const attempted = attempts?.includes(`'${owner}'`) === true;
        let evidence = edge.incomplete ? 'unknown' : 'not observed';
        if (attempted) {
          evidence = 'no terminal';
        }
        if (partial) {
          evidence = 'incomplete';
        }
        summary.push(`${label}: ${attempted ? 'delegation attempted, ' : ''}${evidence}`);
      }
      continue;
    }
    const { count, first, last, second } = sample;
    const items = [first.text];
    if (second) {
      items.push(second.text);
    }
    if (count > 3) {
      items.push('…');
    }
    if (count > 2) {
      items.push(last.text);
    }
    summary.push(`${label}: ${count > 255 ? '255+' : count} [${items.join(', ')}]${partial ? ' (incomplete)' : ''}`);
  }
  return summary.join('; ');
};
