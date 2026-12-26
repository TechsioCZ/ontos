import { randomUUID } from 'node:crypto';
import { expect, it } from 'effect-rstest';
import { discoveryFailureSummary } from '../integration/support/commerce-search-discovery-failure.mts';

const contextOwner = 'commerce-customer-context';
const searchOwner = 'commerce-search';
const storefront = 'commerce-storefront-api';
const id = randomUUID();
const served = (key: string, time: string, span: number, correlation = id) =>
  `[12:00:${time}] INFO (#91) http.span=${span}ms: A governed Read was served { readKey: '${key}' } { correlationId: '${correlation}' }\n`;
const pricing = 'commerce.pricing.api.current-pricing-alternatives';
const search = 'commerce.search.api.storefront-product-search';
const edge = `[12:00:10.000] INFO (#1): Commerce storefront request {
  correlationId: '${id}',
  ownersCalled: [ 'commerce-search', 'pricing' ],
  routeKey: 'search.list',
  latencyMillis: 9756
}\n`;
const failure = (name: string, correlation = id) => `[12:00:09.999] WARN (#1): Commerce storefront pricing failure {
  correlationId: '${correlation}',
  pricingBoundary: '${name}'
}\n`;

it('orders correlated terminals before the diagnostic tail without counting owner-read or HTTP records', () => {
  const summary = discoveryFailureSummary(
    new Map([
      [storefront, failure('execution_failed') + edge],
      [searchOwner, served(search, '09.244', 400) + served(search, '01.244', 300)],
      [
        'pricing',
        `{"path":"/reads/current-pricing-alternatives","type":"owner-read"}\n${served(
          pricing,
          '08.244',
          6000,
        )}[12:00:08.245] INFO (#91) http.span=6001ms: Sent HTTP response { 'http.status': 200 }\n${served(
          pricing,
          '09.244',
          1,
          randomUUID(),
        )}${'private'.repeat(5000)}\n`,
      ],
      [
        contextOwner,
        `${served(
          'commerce.customer-context.api.customer-price-group-resolution',
          '05.244',
          71,
        )}[12:00:06.244] WARN (#29) http.span=83ms: A governed Read did not succeed {
  failures: [ { code: 'private' } ],
  readKey: 'commerce.customer-context.api.pricing-purchase-context-verification'
} { correlationId: '${id}' }\n`,
      ],
    ]),
    id,
  );
  expect(summary).toBe(
    'pricing boundary: execution_failed; Search: 2 [served 300ms ~@700..1000ms, served 400ms ~@8600..9000ms]; Pricing: 1 [served 6000ms ~@2000..8000ms]; PurchaseVerify: 1 [failed 83ms ~@5917..6000ms]; PriceGroups: 1 [served 71ms ~@4929..5000ms]; Stock: incomplete',
  );
});

it('distinguishes a delegation attempt from a completed read or no evidence, even with truncated and unrelated records', () => {
  const summary = discoveryFailureSummary(
    new Map([
      [storefront, edge + failure('execution_cutoff') + failure('answer_expired', randomUUID()) + failure('private')],
      [
        'pricing',
        served(pricing, '07.111', 123, randomUUID()) +
          served('unrelated', '07.100', 58) +
          served(pricing, '08.244', 10).slice(0, -3),
      ],
      [searchOwner, ''],
      ['availability', served(pricing, '08.244', 1)],
    ]),
    id,
  );
  expect(summary).toBe(
    'pricing boundary: execution_cutoff; Search: delegation attempted, no terminal; Pricing: delegation attempted, incomplete; Stock: not observed',
  );
});

it('bounds durations and counts and never promotes malformed or uncorrelated fields', () => {
  const summary = discoveryFailureSummary(
    new Map([
      [storefront, failure('answer_expired').replace('correlationId:', 'othercorrelationId:')],
      ['pricing', served(pricing, '07.111', 9_999_999).repeat(300)],
    ]),
    id,
  );
  expect(summary).toBe(
    'pricing boundary: not observed; Search: incomplete; Pricing: 255+ [served, served, …, served]; Stock: incomplete',
  );
});

it('discards clipped records and keeps the earliest two and last correlated terminals in a noisy suffix', () => {
  const noise = 'private'.repeat(50_000);
  const summary = discoveryFailureSummary(
    new Map([
      [storefront, `${failure('execution_failed') + noise}\n${failure('delegation_cutoff')}${edge}`],
      [
        searchOwner,
        `${noise}\n${['09', '03', '07', '01', '02']
          .map((seconds) => served(search, `${seconds}.244`, Number(seconds)))
          .join('')}${'x'.repeat(10_240)}\n`,
      ],
      ['pricing', `${served(pricing, '08.244', 900) + noise}\n`],
      ['availability', noise + served('commerce.availability.api.current-availability-set', '07.244', 1)],
    ]),
    id,
  );
  expect(summary).toBe(
    'pricing boundary: delegation_cutoff (incomplete); Search: 5 [served 1ms ~@999..1000ms, served 2ms ~@1998..2000ms, …, served 9ms ~@8991..9000ms] (incomplete); Pricing: delegation attempted, incomplete; Stock: incomplete',
  );
});

it('does not treat an unterminated record or an unknown process alias as evidence', () => {
  expect(
    discoveryFailureSummary(
      new Map([
        [storefront, failure('execution_cutoff').trimEnd()],
        ['commerce-pricing', served(pricing, '08.244', 1)],
        ['pricing', served(pricing, '08.244', 1).trimEnd()],
      ]),
      id,
    ),
  ).toBe('pricing boundary: unknown (incomplete); Search: incomplete; Pricing: incomplete; Stock: incomplete');
});

const read = (key: string) => served(key, '01.244', 25);
it('separates initial application and proof reads from renewal on the same listing', () => {
  const application = 'commerce.storefront-registry.api.current-storefront-application';
  const proof = 'commerce.customer-context.api.issue-storefront-discovery-proof';
  const summary = discoveryFailureSummary(
    new Map([
      [storefront, edge],
      ['storefront-registry', served(application, '00.644', 345) + read(proof)],
      [contextOwner, served(proof, '01.244', 572) + served(proof, '08.244', 91) + read(application)],
      [searchOwner, served(search, '04.244', 2900)],
    ]),
    id,
  );
  expect(summary).toContain(
    'Registry: 1 [served 345ms ~@55..400ms]; Proof: 2 [served 572ms ~@428..1000ms, served 91ms ~@7909..8000ms]; Search: 1 [served 2900ms ~@1100..4000ms]',
  );
});

it('labels only known context, market and availability reads on their owning processes', () => {
  const summary = discoveryFailureSummary(
    new Map([
      [storefront, edge],
      [contextOwner, read('commerce.customer-context.api.storefront-purchasing-context')],
      [
        'commerce-market-catalog',
        [
          'commerce.market-catalog.api.resolve-commerce-market',
          'commerce.market-catalog.api.pricing-current-market-evidence',
          'commerce.market-catalog.api.verify-market-eligibility-v1',
          'commerce.market-catalog.api.private',
        ]
          .map(read)
          .join(''),
      ],
      ['availability', read('commerce.availability.api.current-availability-set')],
    ]),
    id,
  );
  expect(summary).toBe(
    'pricing boundary: not observed; Search: delegation attempted, incomplete; Pricing: delegation attempted, incomplete; Context: 1 [served 25ms ~@975..1000ms]; Market: 1 [served 25ms ~@975..1000ms]; PricingMarket: 1 [served 25ms ~@975..1000ms]; MarketVerify: 1 [served 25ms ~@975..1000ms]; Stock: 1 [served 25ms ~@975..1000ms]',
  );
});

it('separates Search roster cost from Pricing replay without attributing another correlation to this buyer', () => {
  const quantity = 'commerce.catalog.api.quantity-basis-compatibility';
  const summary = discoveryFailureSummary(
    new Map([
      [storefront, edge],
      [
        'catalog',
        read('commerce.catalog.api.catalog-retail-search-pricing') +
          served(quantity, '04.244', 91) +
          served(quantity, '06.244', 550, randomUUID()),
      ],
      ['assortment', read('commerce.assortment.api.discovery-disclosure') + read(quantity)],
    ]),
    id,
  );
  expect(summary).toContain(
    'Disclosure: 1 [served 25ms ~@975..1000ms]; Roster: 1 [served 25ms ~@975..1000ms]; Quantity: 1 [served 91ms ~@3909..4000ms]',
  );
});

it('counts only correlated Inventory reads from the stock control', () => {
  const backend = 'commerce.inventory.api.inventory-backend-configuration-current';
  const positions = 'commerce.inventory.api.current-relevant-stock-position-set';
  const summary = discoveryFailureSummary(
    new Map([
      [storefront, edge],
      ['inventory', read(backend) + served(backend, '02.244', 91, randomUUID()) + read(positions)],
      ['availability', read(backend)],
    ]),
    id,
  );
  expect(summary).toContain('Backend: 1 [served 25ms ~@975..1000ms]; Positions: 1 [served 25ms ~@975..1000ms]');
});
