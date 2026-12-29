import { Effect, Layer, Order } from 'effect';
import { expect, it } from 'effect-rstest';

import { OutputBuildersLive } from '../../../src/ports/output-builders-live.ts';
import { FeedStatePortDatabaseLive } from '../../../src/refresh/feed-state.ts';
import {
  acceptanceServices,
  act,
  activeFeed,
  documentPath,
  lastFailureReason,
  feedPayloadOf,
  makeAcceptanceWorld,
  newApplication,
  OPERATOR,
  refresh,
  serve,
  workerRun,
  requestRefresh,
} from '../../support/acceptance-world.fixture.ts';
import { unavailablePortsLive } from '../../support/unavailable-ports.fixture.ts';
import type { FeedSpec, OwnerFacts } from '../../support/acceptance-world.fixture.ts';
import { ABSENT, offer, OUTAGE, selectionOf, uuid as selectionId } from '../../support/feed-world.fixture.ts';
import type { WorldOffer } from '../../support/feed-world.fixture.ts';
import { databaseOf } from '../../support/refresh-world.fixture.ts';
import { uuid } from '../../support/schema-world.fixture.ts';
import { feedItemsOf, textOf } from '../../support/xml-wellformed.ts';
import { xmllintOf, hasXmllint } from '../../support/xmllint.ts';

/*
 * Acceptance of #1745 for the D27 layer: the three feeds are downloaded without any session from the serving boundary and
 * their offers are compared with what the owners state for exactly that Selection, Quantity and Unit. The serving
 * boundary is the test-owned `HttpApi` over the real `PublicDocuments` service, and every owner fact is a test world's:
 * nothing here is compared with a D25 page, so none of it is an integrated PASS.
 */

const OUTPUTS = ['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const;
type Output = (typeof OUTPUTS)[number];

const FIELDS = {
  GOOGLE_MERCHANT: { id: 'g:id', image: 'g:image_link', link: 'link', price: 'g:price' },
  HEUREKA: { id: 'ITEM_ID', image: 'IMGURL', link: 'URL', price: 'PRICE_VAT' },
  ZBOZI: { id: 'ITEM_ID', image: 'IMGURL', link: 'URL', price: 'PRICE_VAT' },
} as const satisfies Record<Output, Record<string, string>>;

const variant = (n: number) => selectionOf({ variantId: selectionId(n) });
const address = (name: string) => `https://obchod.cz/p/${name}`;
const image = (name: string) => `https://cdn.obchod.cz/i/${name}.jpg`;

const stated = (name: string, patch: Partial<WorldOffer> & Pick<WorldOffer, 'selection'>) =>
  offer(patch.selection, {
    address: address(name),
    description: { brandName: 'Acme', description: `Description of ${name}.`, gtin: '4006381333931', name },
    image: image(name),
    ...patch,
  });

/** Two variants of one product, five loose pieces as a minimum and one pack of five. */
const OFFERS = [
  stated('red', { price: '120.00', selection: variant(11) }),
  stated('blue', { availability: 'UNAVAILABLE', price: '240.00', selection: variant(12) }),
  stated('loose-five', {
    minimum: { amount: '5', unit: 'piece' },
    price: '500.00',
    selection: selectionOf({ quantity: { amount: '5', unit: 'piece' }, variantId: selectionId(13) }),
  }),
  stated('pack-of-five', {
    price: '450.00',
    selection: selectionOf({ quantity: { amount: '1', unit: 'pack' }, variantId: selectionId(14) }),
  }),
] as const;

interface Listed {
  readonly id: string;
  readonly image: string | undefined;
  readonly price: string | undefined;
}

/** The offers of a served feed by their link. */
const offersOf = (output: Output, document: string): ReadonlyMap<string, Listed> => {
  const fields = FIELDS[output];
  const listed = new Map<string, Listed>();
  for (const item of feedItemsOf(document)) {
    const link = textOf(item, fields.link) ?? '';
    const id = textOf(item, fields.id) ?? '';
    expect(id).toMatch(/\S/u);
    expect(listed.has(link)).toBe(false);
    listed.set(link, { id, image: textOf(item, fields.image), price: textOf(item, fields.price) });
  }
  return listed;
};

/** One application with one feed of each recipient, each under its own selling company and account. */
const threeFeeds = Effect.fnUntraced(function* threeFeeds(channel: 'B2B' | 'B2C' = 'B2C') {
  const world = yield* makeAcceptanceWorld;
  const tenantId = yield* uuid;
  const application = yield* newApplication;
  const sellingLegalEntityId = yield* uuid;
  const feeds = yield* Effect.forEach(
    OUTPUTS,
    (output) =>
      uuid.pipe(
        Effect.flatMap((account) =>
          activeFeed(world, { account, application, channel, output, sellingLegalEntityId, tenantId }),
        ),
        Effect.map((target) => ({ output, target })),
      ),
    { concurrency: 1 },
  );
  return { application, feeds, sellingLegalEntityId, tenantId, world };
});

type Feeds = Effect.Success<ReturnType<typeof threeFeeds>>;

const rebuild = (setup: Feeds, facts: OwnerFacts) =>
  Effect.forEach(
    setup.feeds,
    ({ output, target }) =>
      refresh(setup.world, target, facts).pipe(Effect.map((result) => ({ outcome: result.outcome, output }))),
    { concurrency: 1 },
  );

const issuedAll = OUTPUTS.map((output) => ({ outcome: 'ISSUED', output }));

it.layer(acceptanceServices, { excludeTestServices: true })(
  'acceptance #1745: the served feeds state the owners’ offer facts',
  (suite) => {
    suite.effect(
      'each recipient’s file lists exactly the offers it can express, at the price of the whole stated quantity',
      () =>
        Effect.scoped(
          Effect.gen(function* compareOffers() {
            const setup = yield* threeFeeds();
            expect(yield* rebuild(setup, { offers: OFFERS })).toEqual(issuedAll);
            const { download } = yield* serve(setup.world);

            const served = yield* Effect.forEach(
              setup.feeds,
              ({ output, target }) => download(documentPath(target)).pipe(Effect.map((answer) => ({ answer, output }))),
              { concurrency: 1 },
            );
            const ids = new Map<string, Set<string>>();
            for (const { answer, output } of served) {
              expect({ output, status: answer.status }).toEqual({ output, status: 200 });
              expect(answer.headers['content-type']).toContain('xml');
              expect(answer.headers['etag']).toBeDefined();
              expect(answer.headers['cache-control']).toBe('no-cache');
              if (hasXmllint) {
                expect(xmllintOf(answer.text)).toEqual({ ok: true, report: '' });
              }
              const listed = offersOf(output, answer.text);
              // Five loose pieces have no one-piece price for Heureka and Zboží.cz and are never divided into one.
              const expected =
                output === 'GOOGLE_MERCHANT' ? ['blue', 'loose-five', 'pack-of-five', 'red'] : ['pack-of-five', 'red'];
              expect({ links: [...listed.keys()].toSorted(Order.String), output }).toEqual({
                links: expected.map(address),
                output,
              });
              const price = (name: string) => listed.get(address(name))?.price;
              const suffix = output === 'GOOGLE_MERCHANT' ? ' CZK' : '';
              expect(price('red')).toBe(`120.00${suffix}`);
              expect(price('pack-of-five')).toBe(`450.00${suffix}`);
              // Where the recipient takes a minimum of five pieces, the price is of the five and never of one of them.
              expect(price('loose-five')).toBe(output === 'GOOGLE_MERCHANT' ? '500.00 CZK' : undefined);
              for (const [link, entry] of listed) {
                expect(entry.image).toBe(image(link.slice(link.lastIndexOf('/') + 1)));
                ids.set(link, (ids.get(link) ?? new Set()).add(entry.id));
              }
              expect(answer.text).not.toMatch(/90\.00|100\.00/u);
            }
            // One offer keeps one identifier in every recipient's file, and no two offers share one.
            expect([...ids.values()].map((set) => set.size)).toEqual([...ids.values()].map(() => 1));
            expect(new Set([...ids.values()].flatMap((set) => [...set])).size).toBe(ids.size);
          }),
        ),
      { timeout: 60_000 },
    );

    suite.effect(
      'two offers the owner gives one address cannot be told apart, so neither is listed',
      () =>
        Effect.scoped(
          Effect.gen(function* oneAddress() {
            const setup = yield* threeFeeds();
            // One Variant sold loose and as a pack of five: the address names the Variant and neither offer.
            const shared = [
              stated('shared', { price: '120.00', selection: variant(11) }),
              stated('shared', {
                price: '450.00',
                selection: selectionOf({ quantity: { amount: '1', unit: 'pack' }, variantId: selectionId(11) }),
              }),
              stated('blue', { selection: variant(12) }),
            ];
            expect(yield* rebuild(setup, { offers: shared })).toEqual(issuedAll);
            const { download } = yield* serve(setup.world);
            for (const { output, target } of setup.feeds) {
              const answer = yield* download(documentPath(target));
              expect({ links: [...offersOf(output, answer.text).keys()], output }).toEqual({
                links: [address('blue')],
                output,
              });
            }
          }),
        ),
      { timeout: 60_000 },
    );

    suite.effect(
      'a public B2B feed states the B2B facts of its own target and the B2C file keeps its own',
      () =>
        Effect.scoped(
          Effect.gen(function* publicB2b() {
            const world = yield* makeAcceptanceWorld;
            const tenantId = yield* uuid;
            const application = yield* newApplication;
            const sellingLegalEntityId = yield* uuid;
            const { download } = yield* serve(world);
            const red = variant(11);
            for (const output of ['HEUREKA', 'GOOGLE_MERCHANT'] as const) {
              const spec = { application, output, sellingLegalEntityId, tenantId } satisfies Partial<FeedSpec>;
              const retail = yield* activeFeed(world, { ...spec, account: yield* uuid });
              const business = yield* activeFeed(world, { ...spec, account: yield* uuid, channel: 'B2B' });
              yield* refresh(world, retail, { offers: [stated('red', { price: '120.00', selection: red })] });
              yield* refresh(world, business, { offers: [stated('red', { price: '99.00', selection: red })] });
              const [b2c, b2b] = yield* Effect.all([download(documentPath(retail)), download(documentPath(business))], {
                concurrency: 1,
              });
              const retailOffer = offersOf(output, b2c.text).get(address('red'));
              const businessOffer = offersOf(output, b2b.text).get(address('red'));
              expect(retailOffer?.price).toContain('120.00');
              expect(businessOffer?.price).toContain('99.00');
              expect(b2c.text).not.toContain('99.00');
              expect(businessOffer?.id).toBe(retailOffer?.id);
            }
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'a pack of two states the total of the pack in every file, and a half of it appears nowhere',
      () =>
        Effect.scoped(
          Effect.gen(function* packOfTwo() {
            const setup = yield* threeFeeds();
            const offers = [
              stated('pack-of-two', {
                price: '1200.00',
                selection: selectionOf({ quantity: { amount: '1', unit: 'pack' }, variantId: selectionId(14) }),
              }),
              // The same stated as a minimum of two loose pieces, which only Google can express.
              stated('two-pieces', {
                minimum: { amount: '2', unit: 'piece' },
                price: '1200.00',
                selection: selectionOf({ quantity: { amount: '2', unit: 'piece' }, variantId: selectionId(13) }),
              }),
            ];
            expect(yield* rebuild(setup, { offers })).toEqual(issuedAll);
            const { download } = yield* serve(setup.world);
            for (const { output, target } of setup.feeds) {
              const answer = yield* download(documentPath(target));
              const listed = offersOf(output, answer.text);
              const price = output === 'GOOGLE_MERCHANT' ? '1200.00 CZK' : '1200.00';
              expect(listed.get(address('pack-of-two'))?.price).toBe(price);
              expect(listed.get(address('two-pieces'))?.price).toBe(output === 'GOOGLE_MERCHANT' ? price : undefined);
              expect(answer.text).not.toMatch(/(?<![\d.])600(?!\d)|unit_pricing|UNIT_PRICE/u);
            }
          }),
        ),
      { timeout: 60_000 },
    );

    suite.effect(
      'one offer keeps one Google id in two languages, and each language is judged on its own evidence',
      () =>
        Effect.scoped(
          Effect.gen(function* twoLanguages() {
            const world = yield* makeAcceptanceWorld;
            const spec = {
              account: yield* uuid,
              application: yield* newApplication,
              output: 'GOOGLE_MERCHANT',
              sellingLegalEntityId: yield* uuid,
              tenantId: yield* uuid,
            } satisfies FeedSpec;
            const czech = yield* activeFeed(world, spec);
            const german = yield* activeFeed(world, { ...spec, language: 'de', source: 'german-source' });
            const red = stated('red', { selection: variant(11) });
            const facts = { offers: [red] };
            expect((yield* refresh(world, czech, facts)).outcome).toBe('ISSUED');
            expect((yield* refresh(world, german, facts)).outcome).toBe('ISSUED');
            const { download } = yield* serve(world);
            const idIn = (target: typeof czech) =>
              download(documentPath(target)).pipe(
                Effect.map(({ text }) => offersOf('GOOGLE_MERCHANT', text).get(address('red'))?.id),
              );
            const id = yield* idIn(czech);
            expect(id).toBeDefined();
            expect(yield* idIn(german)).toBe(id);

            // The disclosure ends for the German context only; the Czech one stays as its own evidence states it.
            const germanLost = yield* refresh(world, german, { offers: [{ ...red, disclosed: false }] });
            expect(germanLost.outcome).toBe('NOT_STAGED');
            expect(yield* lastFailureReason(world, german)).toBe('ALL_OFFERS_WITHHELD');
            expect((yield* refresh(world, czech, facts)).outcome).toBe('ISSUED');
            expect(yield* idIn(czech)).toBe(id);
            // Its only offer is withheld and the owners bound no evidence, so nothing stays issued in German.
            const withheld = yield* download(documentPath(german));
            expect([withheld.status, withheld.headers['cache-control']]).toEqual([503, 'no-store']);
            expect(withheld.text).not.toContain(address('red'));
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'a price or image change keeps the offer identity; a lost disclosure leaves the file and stays out',
      () =>
        Effect.scoped(
          Effect.gen(function* changes() {
            const setup = yield* threeFeeds();
            yield* rebuild(setup, { offers: OFFERS });
            const { download } = yield* serve(setup.world);
            const downloadAll = Effect.forEach(
              setup.feeds,
              ({ output, target }) =>
                download(documentPath(target)).pipe(Effect.map((answer) => ({ answer, output, target }))),
              { concurrency: 1 },
            );
            const before = (yield* downloadAll).map(({ answer, output, target }) => {
              const id = offersOf(output, answer.text).get(address('red'))?.id;
              expect(id).toBeDefined();
              return { answer, id, output, target };
            });

            const [, ...rest] = OFFERS;
            const changed = [
              stated('red', { image: image('red-v2'), price: '130.00', selection: variant(11) }),
              ...rest,
            ];
            expect(yield* rebuild(setup, { offers: changed })).toEqual(issuedAll);
            for (const { answer, id, output, target } of before) {
              const now = yield* download(documentPath(target), { 'if-none-match': answer.headers['etag'] ?? '' });
              expect({ output, status: now.status }).toEqual({ output, status: 200 });
              const fresh = offersOf(output, now.text);
              expect(fresh.get(address('red'))?.id).toBe(id);
              expect(fresh.get(address('red'))?.price).toContain('130.00');
              expect(fresh.get(address('red'))?.image).toBe(image('red-v2'));
              expect(now.headers['etag']).not.toBe(answer.headers['etag']);
            }

            // #1733: the address moves to the application's other host and no signal says so.
            const movedTo = 'https://obchod.sk/p/red';
            const moved = [
              stated('red', { address: movedTo, image: image('red-v2'), price: '130.00', selection: variant(11) }),
              ...rest,
            ];
            expect(yield* rebuild(setup, { offers: moved })).toEqual(issuedAll);
            for (const { id, output, target } of before) {
              const now = yield* download(documentPath(target));
              const items = offersOf(output, now.text);
              expect(items.get(movedTo)?.id).toBe(id);
              expect(items.has(address('red'))).toBe(false);
            }

            const hidden = [stated('red', { disclosed: false, selection: variant(11) }), ...rest];
            expect(yield* rebuild(setup, { offers: hidden })).toEqual(issuedAll);
            expect(yield* rebuild(setup, { offers: hidden })).toEqual(issuedAll);
            for (const { output, target } of before) {
              const now = yield* download(documentPath(target));
              expect({ output, status: now.status }).toEqual({ output, status: 200 });
              expect(offersOf(output, now.text).has(address('red'))).toBe(false);
              expect(now.text).not.toContain('red');
            }
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'a mandatory fact no owner can state issues nothing: no zero price, no empty file',
      () =>
        Effect.scoped(
          Effect.gen(function* missingEvidence() {
            const setup = yield* threeFeeds();
            const red = variant(11);
            const { download } = yield* serve(setup.world);
            for (const patch of [{ price: OUTAGE }, { address: OUTAGE }, { availability: OUTAGE }] as const) {
              const results = yield* rebuild(setup, { offers: [stated('red', { ...patch, selection: red })] });
              expect(results.filter(({ outcome }) => outcome === 'ISSUED')).toEqual([]);
              for (const { target } of setup.feeds) {
                const answer = yield* download(documentPath(target));
                expect(answer.status).toBe(503);
                expect(answer.headers['cache-control']).toBe('no-store');
                expect(answer.text).not.toMatch(/SHOPITEM|<item>|0\.00/u);
              }
            }
            // An offer whose address the owner confirms absent is left out; it is never given an invented one.
            const absent = [
              stated('red', { address: ABSENT, selection: red }),
              stated('blue', { selection: variant(12) }),
            ];
            yield* rebuild(setup, { offers: absent });
            const [first] = setup.feeds;
            const answer = yield* download(documentPath(first.target));
            expect([...offersOf(first.output, answer.text).keys()]).toEqual([address('blue')]);
          }),
        ),
      { timeout: 90_000 },
    );

    suite.effect(
      'with every owner port unavailable a feed is not created, and the worker builds and serves nothing',
      () =>
        Effect.scoped(
          Effect.gen(function* everyOwnerUnavailable() {
            const setup = yield* threeFeeds();
            const [{ target }] = setup.feeds;
            // The builders of the worker host (`workerBuildersLive`), with every owner port unavailable. Production binds `src/owners/composition.ts`.
            const builders = OutputBuildersLive.pipe(
              Layer.provideMerge(FeedStatePortDatabaseLive.pipe(Layer.provide(databaseOf(setup.world)))),
              Layer.provide(unavailablePortsLive),
            );
            yield* requestRefresh(setup.world, target);
            const result = yield* workerRun(setup.world, target, builders, { owners: unavailablePortsLive });
            expect(result.outcome).not.toBe('ISSUED');
            const { download } = yield* serve(setup.world);
            const answer = yield* download(documentPath(target));
            expect(answer.status).toBe(503);

            // The same Action service under unavailable ports refuses to create a target.
            const payload = yield* feedPayloadOf({
              account: yield* uuid,
              application: setup.application,
              output: 'HEUREKA',
              sellingLegalEntityId: yield* uuid,
              tenantId: setup.tenantId,
            });
            const refused = yield* act(setup.world, setup.tenantId, (operations, collector) =>
              operations.createTarget({ collector, payload, principalId: OPERATOR }),
            ).pipe(Effect.provide(unavailablePortsLive), Effect.flip, Effect.orDie);
            expect(String(refused)).toContain('Unavailable');
          }),
        ),
      { timeout: 90_000 },
    );
  },
);
