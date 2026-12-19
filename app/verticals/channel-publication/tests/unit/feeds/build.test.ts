import { readFileSync, readdirSync } from 'node:fs';

import { Effect, Layer, Order, Predicate, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SitemapContextSchema } from '../../../src/domain/context.ts';
import { buildFeed } from '../../../src/feeds/build.ts';
import { buildReportOfFeed } from '../../../src/feeds/report.ts';
import type { BuiltFeed } from '../../../src/feeds/build.ts';
import { CatalogCategoriesPortUnavailable } from '../../../src/feeds/categories.ts';
import { FeedStatePortUnavailable, assembleFeedConfiguration } from '../../../src/feeds/configuration.ts';
import type { FeedConfiguration } from '../../../src/feeds/configuration.ts';
import { publicLeaksOf } from '../../../src/lifecycle/public-gate.ts';
import { selectionPartOfKey } from '../../../src/domain/items.ts';
import { identityOf, offerIdentityKey } from '../../../src/offers/external-id.ts';
import type { OutputStopped } from '../../../src/offers/output-stopped.ts';
import { CatalogOffersPort } from '../../../src/ports/catalog-offers.ts';
import { OutputBuilders } from '../../../src/ports/output-builder.ts';
import { encodedSitemapContext, otherTarget, target } from '../domain/fixtures.ts';
import { FeedOutputBuildersLive } from '../../support/builders.fixture.ts';
import {
  ABSENT,
  OUTAGE,
  buildRequestFor,
  builtOf,
  configurationOf,
  contextOf,
  digestLayer,
  documentOf,
  exclusionLabel,
  feedBuildLayer,
  feedConfigurationOf,
  feedStateDown,
  feedWorld,
  offer,
  registrationOf,
  runFeed,
  selectionOf,
  stoppedOf,
  uuid,
  worldCategories,
} from '../../support/feed-world.fixture.ts';
import type { WorldOffer } from '../../support/feed-world.fixture.ts';
import { expectTagged } from '../../support/tagged.ts';
import { childNamed, feedItemsOf, firstFeedItem, parseXml, tagsOf, textOf } from '../../support/xml-wellformed.ts';

/*
 * #1729 to #1733 end to end: one complete document or the reason there is none. Owners are test-only answers
 * (`tests/support/feed-world.fixture.ts`); every result here is a D27-layer proof, never an integrated PASS.
 */

const sel = (n: number) => selectionOf({ variantId: uuid(100 + n) });
const world = (count: number) => Array.from({ length: count }, (_unused, index) => offer(sel(index)));
const heureka = contextOf('HEUREKA');
const labels = (result: Result.Result<BuiltFeed, OutputStopped>) =>
  builtOf(result).report.withheld.map(({ exclusion }) => exclusionLabel(exclusion));
const heldRow = (identityKey: string, externalId: string) => ({ externalId, identityKey, targetId: target });

describe('Complete inventory (#1731, #1733)', () => {
  it.effect('reads every page of the Catalog and lists each offer once', () =>
    Effect.gen(function* paged() {
      const result = yield* runFeed(heureka, world(7), { world: { pageSize: 3 } });
      expect(builtOf(result).outcome.itemCount).toBe(7);
      expect(feedItemsOf(documentOf(result))).toHaveLength(7);
    }),
  );

  it.effect('issues nothing when the Catalog does not state its sellable set complete', () =>
    Effect.gen(function* notEstablished() {
      const result = yield* runFeed(heureka, world(3), { world: { completeness: 'not-established' } });
      expect(stoppedOf(result).reason).toBe('ELIGIBLE_SET_NOT_ESTABLISHED');
    }),
  );

  it.effect('issues nothing for an incomplete, refused or unavailable traversal', () =>
    Effect.gen(function* traversal() {
      const expectations = [
        ['incomplete', 'ELIGIBLE_SET_NOT_ESTABLISHED'],
        ['refused', 'OWNER_REFUSED_CONTEXT'],
        ['down', 'MANDATORY_FACT_UNVERIFIABLE'],
      ] as const;
      for (const [mode, reason] of expectations) {
        const result = yield* runFeed(heureka, world(3), { world: { traversal: mode } });
        expect(stoppedOf(result).reason).toBe(reason);
      }
    }),
  );

  it.effect('begins the traversal again when a change overtakes it, a bounded number of times', () =>
    Effect.gen(function* overtaken() {
      const paged = { pageSize: 3 };
      const settled = yield* runFeed(heureka, world(7), { world: { ...paged, expiries: 2 } });
      expect(builtOf(settled).outcome.itemCount).toBe(7);
      const restless = stoppedOf(yield* runFeed(heureka, world(7), { world: { ...paged, expiries: 3 } }));
      expect([restless.reason, restless.cause]).toEqual([
        'ELIGIBLE_SET_NOT_ESTABLISHED',
        'the Catalog traversal stopped (CURSOR_EXPIRED)',
      ]);
    }),
  );

  it.effect(
    'never issues an empty full document; only a set the owners proved empty is NO_ELIGIBLE_ITEMS, with its evidence',
    () =>
      Effect.gen(function* empty() {
        const proven = stoppedOf(yield* runFeed(heureka, []));
        expect([proven.reason, proven.code]).toEqual(['NO_ELIGIBLE_ITEMS', 'NO_ELIGIBLE_OFFER']);
        expect(proven.evidence?.map(({ owner }) => owner)).toContain('CATALOG');
        // An unproven or failed traversal is no proof of emptiness and never ends a published revision.
        const unproven = stoppedOf(yield* runFeed(heureka, [], { world: { completeness: 'not-established' } }));
        expect([unproven.reason, unproven.evidence]).toEqual(['ELIGIBLE_SET_NOT_ESTABLISHED', undefined]);
      }),
  );

  it.effect(
    'is never NO_ELIGIBLE_ITEMS when offers were listed and every one is withheld: ALL_OFFERS_WITHHELD keeps the revision',
    () =>
      Effect.gen(function* allWithheld() {
        const causes: readonly (readonly [string, readonly WorldOffer[]])[] = [
          ['owner absence', [offer(sel(1), { availability: 'UNAVAILABLE' }), offer(sel(2), { price: ABSENT })]],
          ['format refusal', [offer(sel(1), { description: { brandName: 'Acme', name: 'x' }, price: '0' })]],
          [
            'another language',
            [offer(sel(1), { descriptionLanguage: 'de' }), offer(sel(2), { descriptionLanguage: 'de' })],
          ],
        ];
        for (const [cause, offers] of causes) {
          const stopped = stoppedOf(yield* runFeed(heureka, offers));
          expect({ cause, code: stopped.code, evidence: stopped.evidence, reason: stopped.reason }).toEqual({
            cause,
            code: 'ALL_OFFERS_WITHHELD',
            evidence: [],
            reason: 'ALL_OFFERS_WITHHELD',
          });
          expect(stopped.report?.withheld).toHaveLength(offers.length);
        }
        // The same offers still make a document as soon as one of them is listable: the stop is about all of them.
        expect(
          builtOf(yield* runFeed(heureka, [offer(sel(1), { descriptionLanguage: 'de' }), offer(sel(2))])).outcome
            .itemCount,
        ).toBe(1);
      }),
  );
});

describe('One wrong-language text withholds that offer only (#1730)', () => {
  it.effect('lists the offers that have a text in the target language and reports the one that has not', () =>
    Effect.gen(function* oneOffer() {
      const result = yield* runFeed(contextOf('GOOGLE_MERCHANT'), [
        ...world(3),
        offer(sel(9), { descriptionLanguage: 'de' }),
      ]);
      const built = builtOf(result);
      expect(built.outcome.itemCount).toBe(3);
      expect(labels(result)).toEqual(['DESCRIPTION_LANGUAGE_MISMATCH']);
      expect(built.report.withheld.map(({ identity }) => identity.identityKey)).toEqual([offerIdentityKey(sel(9))]);
    }),
  );
});

describe('Unverifiable facts stop the output, confirmed absence withholds one offer (#1730, #1731)', () => {
  it.effect('stops the whole output for one unverifiable mandatory fact: no partial document', () =>
    Effect.gen(function* stops() {
      const patches: readonly Partial<WorldOffer>[] = [
        { price: OUTAGE },
        { availability: 'INDETERMINATE' },
        { minimum: OUTAGE },
        { address: OUTAGE },
        { disclosed: OUTAGE },
      ];
      for (const patch of patches) {
        const result = yield* runFeed(heureka, [...world(4), offer(sel(9), patch)]);
        expect(stoppedOf(result).reason).toBe('MANDATORY_FACT_UNVERIFIABLE');
      }
    }),
  );

  it.effect('withholds only the offer whose fact is confirmed absent and reports why', () =>
    Effect.gen(function* withholds() {
      const result = yield* runFeed(heureka, [
        ...world(4),
        offer(sel(8), { price: ABSENT }),
        offer(sel(9), { address: ABSENT }),
        offer(sel(10), { disclosed: false }),
      ]);
      const built = builtOf(result);
      expect(built.outcome.itemCount).toBe(4);
      expect(built.report.withheld.map(({ exclusion }) => exclusionLabel(exclusion)).toSorted()).toEqual([
        'OWNER_ABSENT:ADDRESS',
        'OWNER_ABSENT:DISCLOSURE',
        'OWNER_ABSENT:PRICE',
      ]);
    }),
  );
});

describe('An offer without a page stops nothing (#1731, #1745)', () => {
  it.effect('withholds it for the address, whatever another owner cannot tell about it, and lists the others', () =>
    Effect.gen(function* noPage() {
      // A Package Option has no exact page, and Availability cannot tell anything about one.
      const packageOption = selectionOf({
        packageOptionRevisionId: uuid(21),
        quantity: { amount: '1', unit: 'pack' },
        variantId: uuid(109),
      });
      for (const patch of [{ availability: 'INDETERMINATE' }, { price: OUTAGE }, { dispatch: OUTAGE }] as const) {
        const result = yield* runFeed(heureka, [...world(4), offer(packageOption, { address: ABSENT, ...patch })]);
        expect(builtOf(result).outcome.itemCount).toBe(4);
        expect(labels(result)).toEqual(['OWNER_ABSENT:ADDRESS']);
      }
    }),
  );
});

describe('Recipient key and registration (#1729)', () => {
  it.effect('refuses to build when an id is held by another target in the same recipient namespace', () =>
    Effect.gen(function* collision() {
      const [listed] = world(1);
      const identity = yield* identityOf(listed?.selection ?? sel(0)).pipe(Effect.provide(digestLayer));
      const held = [{ externalId: identity.externalId, identityKey: 'another|item|key', targetId: otherTarget }];
      const result = yield* runFeed(heureka, world(1), { held });
      expect(stoppedOf(result).reason).toBe('RECIPIENT_KEY_COLLISION');
      expect(stoppedOf(result).cause).toContain('RECIPIENT_KEY_COLLISION');
    }),
  );

  it.effect('names the colliding offers, and never the other target or its offer, in the stop and in its report', () =>
    Effect.gen(function* named() {
      const offers = world(5);
      const identities = yield* Effect.all(offers.map(({ selection }) => identityOf(selection))).pipe(
        Effect.provide(digestLayer),
      );
      const held = identities.map(({ externalId }, index) => ({
        externalId,
        identityKey: `another|item|${String(index)}`,
        targetId: otherTarget,
      }));
      const stopped = stoppedOf(yield* runFeed(heureka, offers, { held }));
      // The text names a bounded number of offers; the report lists every one (up to its bound) with who holds the id.
      expect(stopped.cause).toContain('OTHER_TARGET');
      expect(stopped.cause).toContain(identities[0]?.identityKey ?? '');
      expect(stopped.cause).not.toContain(identities[4]?.identityKey ?? 'x');
      expect(stopped.report?.collisions).toHaveLength(5);
      expect(stopped.report?.collisions?.[0]).toMatchObject({
        detail: 'held by another publication target of this Tenant',
        key: expect.stringContaining('offer|'),
        reason: 'OTHER_TARGET',
      });
      // An operator of this target alone learns nothing that names the other one (#1742).
      const told = JSON.stringify([stopped.cause, stopped.report]);
      expect(told).not.toContain(otherTarget);
      expect(told).not.toContain('another|item');
    }),
  );

  it.effect('tells an id this very target holds for another item from an id another target holds', () =>
    Effect.gen(function* sameBuild() {
      const [listed] = world(1);
      const identity = yield* identityOf(listed?.selection ?? sel(0)).pipe(Effect.provide(digestLayer));
      const held = [{ externalId: identity.externalId, identityKey: 'x|y', targetId: target }];
      const stopped = stoppedOf(yield* runFeed(heureka, world(1), { held }));
      expect(stopped.report?.collisions?.map(({ reason }) => reason)).toEqual(['OTHER_ITEM_OF_THIS_TARGET']);
    }),
  );

  it.effect('keeps the same id for the same offer held by this very target', () =>
    Effect.gen(function* own() {
      const [listed] = world(1);
      const identity = yield* identityOf(listed?.selection ?? sel(0)).pipe(Effect.provide(digestLayer));
      const held = [{ externalId: identity.externalId, identityKey: identity.identityKey, targetId: target }];
      const result = yield* runFeed(heureka, world(1), { held });
      expect(builtOf(result).report.changes.retained).toEqual([identity.identityKey]);
      expect(textOf(firstFeedItem(documentOf(result)), 'ITEM_ID')).toBe(identity.externalId);
    }),
  );

  it.effect('does not build a Google feed without a feed label', () =>
    Effect.gen(function* feedLabel() {
      const registration = Schema.decodeUnknownSync(Schema.Any)({
        accountKey: 'acct-1',
        sourceKey: 'main',
        targetCountry: 'CZ',
      });
      const result = yield* runFeed(contextOf('GOOGLE_MERCHANT'), world(1), { registration });
      expect(stoppedOf(result).cause).toContain('REGISTRATION_INVALID');
    }),
  );

  it.effect('reports a target registration scope that differs per recipient account and source', () =>
    Effect.gen(function* scope() {
      const one = yield* runFeed(heureka, world(1), { registration: registrationOf('HEUREKA', { sourceKey: 'one' }) });
      const two = yield* runFeed(heureka, world(1), { registration: registrationOf('HEUREKA', { sourceKey: 'two' }) });
      expect(builtOf(one).report.registrationScopeKey).not.toBe(builtOf(two).report.registrationScopeKey);
    }),
  );

  it.effect('does not build when the Tenant state cannot be read', () =>
    Effect.gen(function* state() {
      const down = yield* buildFeed(buildRequestFor(heureka)).pipe(
        Effect.provide(Layer.mergeAll(feedWorld(world(1)), worldCategories(world(1)), feedStateDown, digestLayer)),
        Effect.result,
      );
      expect(stoppedOf(down).cause).toContain('STATE_UNAVAILABLE');
    }),
  );

  it.effect('refuses an invalid or duplicated Tenant configuration entry instead of half applying it', () =>
    Effect.gen(function* invalid() {
      const registration = registrationOf('HEUREKA');
      for (const entries of [
        [{ kind: 'CATEGORY_MAPPING', subjectKey: 'not-a-uuid', value: {} }],
        [{ kind: 'CATEGORY_MAPPING', subjectKey: uuid(50), value: { appliesTo: 'DIRECT' } }],
        [{ kind: 'EXCLUSION', subjectKey: 'k', value: { unexpected: true } }],
        [
          { kind: 'EXCLUSION', subjectKey: 'k', value: {} },
          { kind: 'EXCLUSION', subjectKey: 'k', value: {} },
        ],
      ] as const) {
        const result = yield* Effect.result(assembleFeedConfiguration(registration, entries));
        expect({ entries: JSON.stringify(entries), failed: Result.isFailure(result) }).toEqual({
          entries: JSON.stringify(entries),
          failed: true,
        });
      }
    }),
  );

  it.effect('fails closed with the production bindings that carry no state', () =>
    Effect.gen(function* production() {
      const result = yield* buildFeed(buildRequestFor(heureka)).pipe(
        Effect.provide(
          Layer.mergeAll(feedWorld(world(1)), CatalogCategoriesPortUnavailable, FeedStatePortUnavailable, digestLayer),
        ),
        Effect.result,
      );
      expect(stoppedOf(result).cause).toContain('STATE_UNAVAILABLE');
    }),
  );
});

describe('Tenant exclusion and explicit configurations (#1732, #1733)', () => {
  it.effect('leaves an excluded offer out of this target only and reports the cause', () =>
    Effect.gen(function* exclusion() {
      const worldOffers = world(3);
      const excludedKey = selectionPartOfKey(offerIdentityKey(worldOffers[0]?.selection ?? sel(0)));
      const entries = [{ kind: 'EXCLUSION', subjectKey: excludedKey, value: {} }] as const;
      const excluded = yield* runFeed(heureka, worldOffers, { entries });
      expect(builtOf(excluded).outcome.itemCount).toBe(2);
      const google = yield* runFeed(contextOf('GOOGLE_MERCHANT'), worldOffers);
      expect(builtOf(google).outcome.itemCount).toBe(3);
    }),
  );

  it.effect('keeps an exclusion through a changed address and a temporary loss, and removing it grants nothing', () =>
    Effect.gen(function* lasting() {
      const excludedOffer = offer(sel(0));
      const entries = [
        { kind: 'EXCLUSION', subjectKey: selectionPartOfKey(offerIdentityKey(sel(0))), value: {} },
      ] as const;
      const changes: readonly Partial<WorldOffer>[] = [
        { address: 'https://obchod.cz/p/moved' },
        { price: '999.00' },
        { availability: 'UNAVAILABLE' },
        { disclosed: false },
      ];
      for (const change of changes) {
        const result = yield* runFeed(heureka, [offer(sel(0), change), offer(sel(1))], { entries });
        expect(builtOf(result).outcome.itemCount).toBe(1);
        expect(labels(result)).toEqual(['TENANT_EXCLUDED']);
      }
      // Without the exclusion the standard evaluation decides again: listed, unless its owner does not allow it.
      expect(builtOf(yield* runFeed(heureka, [excludedOffer, offer(sel(1))])).outcome.itemCount).toBe(2);
      const hidden = yield* runFeed(heureka, [offer(sel(0), { disclosed: false }), offer(sel(1))]);
      expect(labels(hidden)).toEqual(['OWNER_ABSENT:DISCLOSURE']);
    }),
  );

  it.effect('exports an explicit Product Configuration only after the Tenant selected it', () =>
    Effect.gen(function* configured() {
      const explicit = offer(selectionOf({ ...configurationOf(31), variantId: uuid(120) }));
      const plain = offer(sel(1));
      const unselected = yield* runFeed(heureka, [plain, explicit]);
      expect(builtOf(unselected).outcome.itemCount).toBe(1);
      const selected = yield* runFeed(heureka, [plain, explicit], {
        entries: [
          { kind: 'PRODUCT_CONFIGURATION_SELECTION', subjectKey: offerIdentityKey(explicit.selection), value: {} },
        ],
      });
      expect(builtOf(selected).outcome.itemCount).toBe(2);
    }),
  );

  it.effect('asks the Catalog about a selected configuration it never lists, and publishes only what it confirms', () =>
    Effect.gen(function* named() {
      const selection = selectionOf({ ...configurationOf(51), variantId: uuid(130) });
      const plain = offer(sel(1));
      const entries = [
        { kind: 'PRODUCT_CONFIGURATION_SELECTION', subjectKey: offerIdentityKey(selection), value: {} },
      ] as const;
      const configured = offer(selection, { listed: false });
      expect(builtOf(yield* runFeed(heureka, [plain, configured])).outcome.itemCount).toBe(1);
      const selected = builtOf(yield* runFeed(heureka, [plain, configured], { entries }));
      expect(selected.outcome.itemCount).toBe(2);
      expect(selected.report.unmatchedRules).toEqual([]);

      // The Catalog confirms no such thing any more: nothing is published for it and the report says why.
      const gone = offer(selection, { description: ABSENT, listed: false });
      const without = builtOf(yield* runFeed(heureka, [plain, gone], { entries }));
      expect(without.outcome.itemCount).toBe(1);
      expect(without.report.unmatchedRules).toEqual([]);
      expect(without.report.withheld).toMatchObject([
        {
          exclusion: { _tag: 'OwnerAbsent', fact: 'DESCRIPTION' },
          identity: { identityKey: offerIdentityKey(selection) },
        },
      ]);

      // Named but absent, with nothing else in the Catalog: nothing is eligible, as without the rule.
      expect(stoppedOf(yield* runFeed(heureka, [gone], { entries })).reason).toBe('NO_ELIGIBLE_ITEMS');

      // A configuration it cannot judge is no reason to publish a file without it, and the stop names it.
      const unjudged = offer(selection, { description: OUTAGE, listed: false });
      const stopped = stoppedOf(yield* runFeed(heureka, [plain, unjudged], { entries }));
      expect(stopped.reason).toBe('MANDATORY_FACT_UNVERIFIABLE');
      expect(stopped.cause).toContain(offerIdentityKey(selection));
    }),
  );
});

describe('Determinism, evidence and signals (#1729, #1733)', () => {
  it.effect(
    'gives the same bytes and digest for the same facts whatever order and paging the Catalog lists them in',
    () =>
      Effect.gen(function* deterministic() {
        const offers = world(5);
        const first = builtOf(yield* runFeed(heureka, offers));
        const reversed = builtOf(yield* runFeed(heureka, offers.toReversed(), { world: { pageSize: 2 } }));
        expect(reversed.outcome.artifacts[0].sha256).toBe(first.outcome.artifacts[0].sha256);
        expect(first.outcome.artifacts[0].contentType).toBe('application/xml; charset=utf-8');
        expect(first.outcome.artifacts[0].kind).toBe('FEED');
      }),
  );

  it.effect('carries the evidence of the owners and the statement that the inventory is complete', () =>
    Effect.gen(function* evidence() {
      const { outcome } = builtOf(yield* runFeed(heureka, world(2)));
      expect(outcome.evidence.length).toBeGreaterThan(0);
      expect(outcome.completeness).toMatchObject({ evidence: { owner: 'CATALOG' } });
    }),
  );

  it('does not import the change signal port: a signal only says to read again and is never a build input', () => {
    const root = new URL('../../../src/', import.meta.url);
    for (const directory of ['feeds', 'offers']) {
      for (const file of readdirSync(new URL(`${directory}/`, root))) {
        expect(readFileSync(new URL(`${directory}/${file}`, root), 'utf-8')).not.toMatch(/change-signals/u);
      }
    }
  });
});

describe('OutputBuilders binding (#1729)', () => {
  const asBuilders = Layer.unwrap(
    feedConfigurationOf('HEUREKA').pipe(
      Effect.map((configuration) => Layer.provide(FeedOutputBuildersLive, feedBuildLayer(world(2), configuration))),
      Effect.orDie,
    ),
  );

  it.effect('answers a feed context with the built artifacts and a sitemap context as not its business', () =>
    Effect.gen(function* binding() {
      const builders = yield* OutputBuilders;
      const built = yield* builders.build(buildRequestFor(heureka));
      expect(built).toMatchObject({ itemCount: 2 });
      const sitemap = Schema.decodeUnknownSync(SitemapContextSchema)(encodedSitemapContext());
      const refused = yield* builders.build({ ...buildRequestFor(heureka), context: sitemap });
      expect(refused).toMatchObject({ code: 'NOT_A_FEED', reason: 'CONTEXT_NOT_SERVED' });
      expect(Predicate.isTagged(refused, 'NotBuilt')).toBe(true);
    }).pipe(Effect.provide(asBuilders)),
  );

  it.effect(
    'carries the finer code, the evidence of a proven empty set and the report of every offer in NotBuilt',
    () =>
      Effect.gen(function* emptyBinding() {
        const builders = yield* OutputBuilders;
        const none = yield* builders.build(buildRequestFor(heureka));
        expectTagged(none, 'NotBuilt', { code: 'NO_ELIGIBLE_OFFER', reason: 'NO_ELIGIBLE_ITEMS' });
        expect(Predicate.isTagged(none, 'NotBuilt') ? none.evidence.map(({ owner }) => owner) : []).toContain(
          'CATALOG',
        );
        expect(Predicate.isTagged(none, 'NotBuilt') ? none.report?.receiver?.claim : undefined).toBe(
          'OWN_ISSUANCE_ONLY',
        );
      }).pipe(
        Effect.provide(
          Layer.unwrap(
            feedConfigurationOf('HEUREKA').pipe(
              Effect.map((configuration) => Layer.provide(FeedOutputBuildersLive, feedBuildLayer([], configuration))),
              Effect.orDie,
            ),
          ),
        ),
      ),
  );

  it.effect('gives a built feed the report of what it withheld and the receiver claim', () =>
    Effect.gen(function* builtBinding() {
      const builders = yield* OutputBuilders;
      const outcome = yield* builders.build(buildRequestFor(heureka));
      expect(Predicate.isTagged(outcome, 'Built') ? outcome.itemCount : -1).toBe(2);
      const report = Predicate.isTagged(outcome, 'Built') ? outcome.report : undefined;
      expect(report?.withheld?.map(({ reason }) => reason)).toEqual(['OWNER_ABSENT']);
      expect(report?.withheld?.[0]?.detail).toBe('PRICE: NOT_SELLABLE');
      expect(report?.receiver).toMatchObject({ claim: 'OWN_ISSUANCE_ONLY', emptyDocument: 'NOT_DOCUMENTED' });
    }).pipe(
      Effect.provide(
        Layer.unwrap(
          feedConfigurationOf('HEUREKA').pipe(
            Effect.map((configuration) =>
              Layer.provide(
                FeedOutputBuildersLive,
                feedBuildLayer([...world(2), offer(sel(9), { price: ABSENT })], configuration),
              ),
            ),
            Effect.orDie,
          ),
        ),
      ),
    ),
  );
});

const configurationWith = (patch: Readonly<Record<string, string>>): FeedConfiguration => ({
  categoryMappings: new Map(),
  categoryOverrides: new Map(),
  excluded: new Set(),
  registration: registrationOf('GOOGLE_MERCHANT', patch),
  selectedConfigurations: new Set(),
});

describe('One identity key for an offer with a minimum quantity (#1729, #1732)', () => {
  // The Catalog lists one piece; the owner's smallest permitted purchase is five. The exported offer is the five.
  const listed = selectionOf({ variantId: uuid(300) });
  const exported = selectionOf({ quantity: { amount: '5', unit: 'piece' }, variantId: uuid(300) });
  const minimumOffer = (patch: Partial<WorldOffer> = {}) =>
    offer(listed, { minimum: { amount: '5', unit: 'piece' }, ...patch });
  const google = contextOf('GOOGLE_MERCHANT');

  it('keys the exported offer by the quantity actually exported, not by the listed one', () => {
    expect(offerIdentityKey(exported)).not.toBe(offerIdentityKey(listed));
  });

  it.effect('excludes the exported offer by its published key, also while its price owner is down', () =>
    Effect.gen(function* excluded() {
      const subjectKey = selectionPartOfKey(offerIdentityKey(exported));
      const entries = [{ kind: 'EXCLUSION', subjectKey, value: {} }] as const;
      const result = yield* runFeed(google, [offer(sel(1)), minimumOffer({ price: OUTAGE })], { entries });
      const built = builtOf(result);
      expect(built.outcome.itemCount).toBe(1);
      expect(labels(result)).toEqual(['TENANT_EXCLUDED']);
      expect(built.report.withheld.map(({ identity }) => identity.identityKey)).toEqual([offerIdentityKey(exported)]);
    }),
  );

  it.effect('does not take the key of the listed quantity for the exported offer', () =>
    Effect.gen(function* notTheListedKey() {
      const value = { recipientCategory: '632' };
      const entries = [{ kind: 'OFFER_OVERRIDE', subjectKey: offerIdentityKey(listed), value }] as const;
      const result = yield* runFeed(google, [minimumOffer()], { entries });
      expect(builtOf(result).outcome.itemCount).toBe(1);
      expect(builtOf(result).report.unmatchedRules.map(({ kind }) => kind)).toEqual(['OFFER_OVERRIDE']);
    }),
  );

  it.effect('exports a configuration only when it is selected under the published key', () =>
    Effect.gen(function* configured() {
      const configuredListed = selectionOf({ ...configurationOf(41), variantId: uuid(301) });
      const configuredExported = { ...configuredListed, quantity: { amount: '5', unit: 'piece' } };
      const offers = [offer(sel(1)), offer(configuredListed, { minimum: { amount: '5', unit: 'piece' } })];
      const underPublished = yield* runFeed(google, offers, {
        entries: [
          { kind: 'PRODUCT_CONFIGURATION_SELECTION', subjectKey: offerIdentityKey(configuredExported), value: {} },
        ],
      });
      expect(builtOf(underPublished).outcome.itemCount).toBe(2);
      const underListed = yield* runFeed(google, offers, {
        entries: [
          { kind: 'PRODUCT_CONFIGURATION_SELECTION', subjectKey: offerIdentityKey(configuredListed), value: {} },
        ],
      });
      expect(builtOf(underListed).outcome.itemCount).toBe(1);
      expect(labels(underListed)).toEqual(['CONFIGURATION_NOT_SELECTED']);
    }),
  );

  it.effect('applies a category exception named by the published key and ignores one named by the listed key', () =>
    Effect.gen(function* exception() {
      const entryFor = (selection: typeof listed) =>
        [
          { kind: 'OFFER_OVERRIDE', subjectKey: offerIdentityKey(selection), value: { recipientCategory: '632' } },
        ] as const;
      const published = yield* runFeed(google, [minimumOffer()], { entries: entryFor(exported) });
      expect(tagsOf(firstFeedItem(documentOf(published)))).toContain('g:google_product_category');
      const unpublished = yield* runFeed(google, [minimumOffer()], { entries: entryFor(listed) });
      expect(tagsOf(firstFeedItem(documentOf(unpublished)))).not.toContain('g:google_product_category');
    }),
  );
});

describe('Registration text that lands in the document or in a key (#1732)', () => {
  const google = contextOf('GOOGLE_MERCHANT');
  const bad = ['a\u0001b', 'a\u0000b', 'a\uFFFEb', 'lone \uD800 surrogate', 'lone \uDC00 low'];

  it.effect('stops with a typed reason and throws no URIError, for every registration field', () =>
    Effect.gen(function* refused() {
      for (const field of ['sourceKey', 'accountKey', 'feedLabel']) {
        for (const value of bad) {
          const result = yield* buildFeed(buildRequestFor(google)).pipe(
            Effect.provide(feedBuildLayer(world(1), configurationWith({ [field]: value }))),
            Effect.result,
          );
          expect({ cause: stoppedOf(result).cause.split(':')[0], field, value }).toEqual({
            cause: 'REGISTRATION_INVALID',
            field,
            value,
          });
        }
      }
    }),
  );

  it.effect('refuses the same text when the configuration is assembled, as a typed refusal', () =>
    Effect.gen(function* assembled() {
      for (const value of bad) {
        const result = yield* Effect.result(
          assembleFeedConfiguration(registrationOf('GOOGLE_MERCHANT', { sourceKey: value }), []),
        );
        expect(Result.isFailure(result) ? result.failure.cause : 'accepted').toBe('CONFIGURATION_INVALID');
      }
    }),
  );

  it.effect('writes an ordinary source key, with characters that need escaping, as the channel title', () =>
    Effect.gen(function* title() {
      const result = yield* runFeed(google, world(1), {
        registration: registrationOf('GOOGLE_MERCHANT', { sourceKey: 'Obchod & <syn> "Č"' }),
      });
      expect(textOf(childNamed(parseXml(documentOf(result)), 'channel'), 'title')).toBe('Obchod & <syn> "Č"');
    }),
  );
});

describe('Tenant rules that no longer match, and a minimum that cannot be read (#1729 rule 7, #1732)', () => {
  const google = contextOf('GOOGLE_MERCHANT');
  const listed = selectionOf({ variantId: uuid(400) });
  const atFive = selectionOf({ quantity: { amount: '5', unit: 'piece' }, variantId: uuid(400) });
  const atTen = selectionOf({ quantity: { amount: '10', unit: 'piece' }, variantId: uuid(400) });
  const excluding = (selection: typeof listed) =>
    [{ kind: 'EXCLUSION', subjectKey: selectionPartOfKey(offerIdentityKey(selection)), value: {} }] as const;

  it.effect('keeps an excluded offer out when its minimum cannot be read, instead of stopping the build', () =>
    Effect.gen(function* outage() {
      // The other offer is of another Product, so the unknown address of the excluded one cannot be its address.
      const other = offer(selectionOf({ productId: uuid(2), variantId: uuid(101) }));
      // The offer was published at five; the exclusion names no quantity, so it needs no minimum to hold.
      const published = yield* identityOf(atFive).pipe(Effect.provide(digestLayer));
      const result = yield* runFeed(google, [other, offer(listed, { minimum: OUTAGE })], {
        entries: excluding(listed),
        held: [{ externalId: published.externalId, identityKey: published.identityKey, targetId: target }],
      });
      const built = builtOf(result);
      expect(built.outcome.itemCount).toBe(1);
      expect(labels(result)).toEqual(['TENANT_EXCLUDED']);
      expect(built.report.withheld.map(({ identity }) => identity.identityKey)).toEqual([offerIdentityKey(listed)]);
      expect(built.report.changes.ended.map(({ cause }) => cause)).toEqual(['TENANT_EXCLUSION']);
      expect(built.report.unmatchedRules).toEqual([]);
    }),
  );

  it.effect('still stops for an unreadable minimum that no exclusion names, and for any other outage', () =>
    Effect.gen(function* stops() {
      const unrelated = yield* runFeed(google, [offer(sel(1)), offer(listed, { minimum: OUTAGE })], {
        entries: excluding(selectionOf({ variantId: uuid(401) })),
      });
      expect(stoppedOf(unrelated).reason).toBe('MANDATORY_FACT_UNVERIFIABLE');
      const priceDown = yield* runFeed(google, [offer(listed, { price: OUTAGE })], {
        entries: excluding(selectionOf({ variantId: uuid(401) })),
      });
      expect(stoppedOf(priceDown).reason).toBe('MANDATORY_FACT_UNVERIFIABLE');
    }),
  );

  it.effect('keeps an exclusion when the minimum quantity changes and reports the rules that name the old one', () =>
    Effect.gen(function* stale() {
      // The Tenant named the offer at five; the owner's smallest permitted purchase is ten now.
      const entries = [
        ...excluding(atFive),
        { kind: 'OFFER_OVERRIDE', subjectKey: offerIdentityKey(atFive), value: { recipientCategory: '632' } },
        ...excluding(selectionOf({ variantId: uuid(499) })),
      ] as const;
      const other = offer(selectionOf({ productId: uuid(2), variantId: uuid(101) }));
      const result = yield* runFeed(google, [other, offer(listed, { minimum: { amount: '10', unit: 'piece' } })], {
        entries,
      });
      const built = builtOf(result);
      expect(built.outcome.itemCount).toBe(1);
      expect(labels(result)).toEqual(['TENANT_EXCLUDED']);
      expect(built.report.withheld.map(({ identity }) => identity.identityKey)).toEqual([offerIdentityKey(atTen)]);
      expect(
        built.report.unmatchedRules.map(({ detail, kind }) => `${kind}: ${detail.slice(0, 22)}`).toSorted(Order.String),
      ).toEqual(['EXCLUSION: no offer of this build', 'OFFER_OVERRIDE: the Selection is offer']);
    }),
  );
});

describe('A registration that changed since the last document (#1729)', () => {
  const [first] = world(1);
  it.effect('says so and compares with the rows of the old registration, so no offer is wrongly new or ended', () =>
    Effect.gen(function* moved() {
      const identity = yield* identityOf(first?.selection ?? sel(0)).pipe(Effect.provide(digestLayer));
      const old = heldRow(identity.identityKey, identity.externalId);
      const built = builtOf(yield* runFeed(heureka, world(1), { heldElsewhere: [old] }));
      expect(built.report.changes).toMatchObject({ added: [], ended: [], retained: [identity.identityKey] });
      expect(buildReportOfFeed(built.report).registrationChanged).toEqual({ heldInOtherNamespace: 1 });
      const unmoved = builtOf(yield* runFeed(heureka, world(1)));
      expect(buildReportOfFeed(unmoved.report).registrationChanged).toBeUndefined();
    }),
  );

  it.effect('ends an offer of the old registration that the next document does not list', () =>
    Effect.gen(function* gone() {
      const stale = heldRow(offerIdentityKey(sel(77)), 'f'.repeat(32));
      const built = builtOf(yield* runFeed(heureka, world(1), { heldElsewhere: [stale] }));
      expect(built.report.changes.ended.map(({ cause, identityKey }) => [cause, identityKey])).toEqual([
        ['NOT_IN_COMPLETE_INVENTORY', stale.identityKey],
      ]);
    }),
  );
});

describe('The addresses a feed builder states for the public gate (#1725, #1729)', () => {
  it.effect('states the link of every listed offer, and its document passes the gate for each recipient', () =>
    Effect.gen(function* stated() {
      for (const output of ['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const) {
        const { outcome } = builtOf(yield* runFeed(contextOf(output), world(3)));
        expect(outcome.listedAddresses).toHaveLength(3);
        expect(outcome.partAddresses).toBeUndefined();
        expect(publicLeaksOf({ output, siteHost: null }, outcome.artifacts, outcome)).toEqual([]);
      }
    }),
  );

  it.effect('does not pass the same document when the builder states one address fewer', () =>
    Effect.gen(function* hidden() {
      const { outcome } = builtOf(yield* runFeed(heureka, world(3)));
      const leaks = publicLeaksOf({ output: 'HEUREKA', siteHost: null }, outcome.artifacts, {
        listedAddresses: outcome.listedAddresses.slice(1),
      });
      expect(leaks.map(({ kind }) => kind)).toEqual(['ADDRESS_NOT_APPROVED']);
    }),
  );
});

const address = (path: string) => `https://obchod.cz${path}`;

describe('An address that may never be public keeps one offer out (#1724, #1725)', () => {
  it.effect('withholds only that offer with a typed reason, and the file passes the public gate', () =>
    Effect.gen(function* refusedAddress() {
      const offers = [
        offer(sel(1), { address: address('/preview/p/1') }),
        offer(sel(2), { address: address('/p/2?key=abc') }),
        offer(sel(3), { address: address('/admin/p/3') }),
        offer(sel(4)),
      ];
      for (const output of ['GOOGLE_MERCHANT', 'HEUREKA', 'ZBOZI'] as const) {
        const result = yield* runFeed(contextOf(output), offers);
        expect({ items: builtOf(result).outcome.itemCount, output }).toEqual({ items: 1, output });
        expect(labels(result)).toEqual([
          'LINK_REFUSED:ADDRESS:PREVIEW_OR_INTERNAL_PATH',
          'LINK_REFUSED:ADDRESS:CREDENTIAL_IN_QUERY',
          'LINK_REFUSED:ADDRESS:PREVIEW_OR_INTERNAL_PATH',
        ]);
        const { artifacts, listedAddresses } = builtOf(result).outcome;
        expect(publicLeaksOf({ output, siteHost: null }, artifacts, { listedAddresses })).toEqual([]);
      }
    }),
  );

  it.effect('withholds for a refused image where one is required, and elsewhere leaves only the image out', () =>
    Effect.gen(function* refusedImage() {
      const offers = [offer(sel(1), { image: address('/draft/a.jpg') }), offer(sel(2))];
      const google = yield* runFeed(contextOf('GOOGLE_MERCHANT'), offers);
      expect(labels(google)).toEqual(['LINK_REFUSED:IMAGE:PREVIEW_OR_INTERNAL_PATH']);
      const listed = yield* runFeed(heureka, offers);
      expect(builtOf(listed).outcome.itemCount).toBe(2);
      expect(documentOf(listed)).not.toContain('/draft/');
      expect(builtOf(listed).report.notes.map(({ field }) => field)).toContain('image');
    }),
  );

  it.effect('is ALL_OFFERS_WITHHELD, never an empty set, when every address is refused', () =>
    Effect.gen(function* everyAddress() {
      const stopped = stoppedOf(yield* runFeed(heureka, [offer(sel(1), { address: address('/preview/p/1') })]));
      expect([stopped.reason, stopped.evidence]).toEqual(['ALL_OFFERS_WITHHELD', []]);
      expect(stopped.report?.withheld?.map(({ reason }) => reason)).toEqual(['LINK_REFUSED']);
    }),
  );
});

describe('An address two offers share identifies neither, whatever keeps one of them out (#1731)', () => {
  const shared = { address: 'https://obchod.cz/p/shared' };
  const ambiguous = 'FORMAT_REFUSED:FIELD_INVALID';

  it.effect('counts an offer the recipient format refuses', () =>
    Effect.gen(function* formatRefused() {
      const loose = offer(sel(1), { ...shared, minimum: { amount: '5', unit: 'piece' } });
      const result = yield* runFeed(heureka, [loose, offer(sel(2), shared), offer(sel(3))]);
      expect(builtOf(result).outcome.itemCount).toBe(1);
      expect(labels(result)).toEqual(['FORMAT_REFUSED:MINIMUM_QUANTITY_ABOVE_ONE_PIECE', ambiguous]);
      expect(documentOf(result)).not.toContain('/p/shared');
    }),
  );

  it.effect('counts an offer the Tenant excludes, also while its minimum cannot be read', () =>
    Effect.gen(function* excluded() {
      const entries = [
        { kind: 'EXCLUSION', subjectKey: selectionPartOfKey(offerIdentityKey(sel(1))), value: {} },
      ] as const;
      const minimums: readonly Partial<WorldOffer>[] = [{}, { minimum: OUTAGE }];
      for (const patch of minimums) {
        const result = yield* runFeed(
          heureka,
          [offer(sel(1), { ...shared, ...patch }), offer(sel(2), shared), offer(sel(3))],
          { entries },
        );
        expect(builtOf(result).outcome.itemCount).toBe(1);
        expect(labels(result)).toEqual(['TENANT_EXCLUDED', ambiguous]);
      }
    }),
  );

  it.effect('counts a configuration the Tenant did not select, and stays ALL_OFFERS_WITHHELD', () =>
    Effect.gen(function* notSelected() {
      const configured = selectionOf({ ...configurationOf(41), variantId: uuid(101) });
      const stopped = stoppedOf(yield* runFeed(heureka, [offer(configured, shared), offer(sel(2), shared)]));
      expect(stopped.reason).toBe('ALL_OFFERS_WITHHELD');
      expect(stopped.report?.withheld).toHaveLength(2);
    }),
  );

  it.effect(
    'stops for an unreadable address of a kept-out offer when an offer of the same Product would be listed',
    () =>
      Effect.gen(function* unreadable() {
        const entries = [
          { kind: 'EXCLUSION', subjectKey: selectionPartOfKey(offerIdentityKey(sel(1))), value: {} },
        ] as const;
        // With the address unreadable it is unknown whether the sibling has the very same one.
        const offers = [offer(sel(1), { address: OUTAGE }), offer(sel(2), shared)];
        const stopped = stoppedOf(yield* runFeed(heureka, offers, { entries }));
        expect([stopped.reason, stopped.cause]).toEqual([
          'MANDATORY_FACT_UNVERIFIABLE',
          'ADDRESS is unverifiable (OWNER_UNAVAILABLE)',
        ]);
        const configured = selectionOf({ ...configurationOf(41), variantId: uuid(101) });
        const notSelected = yield* runFeed(heureka, [offer(configured, { address: OUTAGE }), offer(sel(2))]);
        expect(stoppedOf(notSelected).reason).toBe('MANDATORY_FACT_UNVERIFIABLE');
      }),
  );

  it.effect('does not stop for an unreadable address no listed offer could have, or a confirmed absent one', () =>
    Effect.gen(function* unambiguous() {
      const entries = [
        { kind: 'EXCLUSION', subjectKey: selectionPartOfKey(offerIdentityKey(sel(1))), value: {} },
      ] as const;
      const otherProduct = offer(selectionOf({ productId: uuid(2), variantId: uuid(109) }));
      const cases: readonly (readonly WorldOffer[])[] = [
        // No offer of the excluded offer's Product is in the Catalog's list.
        [offer(sel(1), { address: OUTAGE }), otherProduct],
        // The sibling is out of the file for its own reason, so no link of this Product is published.
        [offer(sel(1), { address: OUTAGE }), offer(sel(2), { price: ABSENT }), otherProduct],
        // The owner confirms the excluded offer has no address: there is nothing to share.
        [offer(sel(1), { address: ABSENT }), offer(sel(2))],
      ];
      for (const offers of cases) {
        expect(builtOf(yield* runFeed(heureka, offers, { entries })).outcome.itemCount).toBe(1);
      }
    }),
  );
});

/** One configured meaning, validated against the stated definition revision. */
const validatedAgainst = (definition: number) =>
  selectionOf({ ...configurationOf(definition, undefined, 40), variantId: uuid(500) });

describe('One offer under two definition revisions (#1729)', () => {
  // Two entries of the Catalog with one meaning, validated against definition revisions 41 and 42.
  const older = validatedAgainst(41);
  const newer = validatedAgainst(42);
  const selected = [
    { kind: 'PRODUCT_CONFIGURATION_SELECTION', subjectKey: offerIdentityKey(older), value: {} },
  ] as const;
  const page = { address: 'https://obchod.cz/p/configured' };
  const stated = { description: { brandName: 'Acme', description: 'A sturdy thing.', name: 'Engraved' }, ...page };
  const configured = (patch: Partial<WorldOffer> = {}) => [
    offer(older, stated),
    offer(newer, { ...stated, image: `https://cdn.obchod.cz/i/${older.variantId}.jpg`, ...patch }),
  ];

  it.effect('lists one offer when both entries export the same facts', () =>
    Effect.gen(function* agreeing() {
      const result = yield* runFeed(heureka, configured(), { entries: selected });
      expect(builtOf(result).outcome.itemCount).toBe(1);
      expect(feedItemsOf(documentOf(result))).toHaveLength(1);
      expect(builtOf(result).outcome.offerKeys?.offers.map(({ identityKey }) => identityKey)).toEqual([
        offerIdentityKey(older),
      ]);
      expect(builtOf(result).report.withheld).toEqual([]);
    }),
  );

  it.effect('withholds only that offer, with its reason, when the entries disagree', () =>
    Effect.gen(function* disagreeing() {
      const patches: readonly Partial<WorldOffer>[] = [
        { price: '130.00' },
        { price: ABSENT },
        { address: 'https://obchod.cz/p/other' },
        { minimum: { amount: '5', unit: 'piece' } },
      ];
      for (const patch of patches) {
        const result = yield* runFeed(heureka, [...configured(patch), offer(sel(1))], { entries: selected });
        expect(builtOf(result).outcome.itemCount).toBe(1);
        expect(new Set(labels(result))).toEqual(new Set(['CATALOG_ENTRIES_DISAGREE']));
        expect(documentOf(result)).not.toContain('Engraved');
        expect(buildReportOfFeed(builtOf(result).report).withheld?.map(({ reason }) => reason)).toContain(
          'CATALOG_ENTRIES_DISAGREE',
        );
      }
    }),
  );

  it.effect('ends a held offer whose entries disagree with that cause', () =>
    Effect.gen(function* ended() {
      const identity = yield* identityOf(older).pipe(Effect.provide(digestLayer));
      const result = yield* runFeed(heureka, [...configured({ price: '130.00' }), offer(sel(1))], {
        entries: selected,
        held: [heldRow(identity.identityKey, identity.externalId)],
      });
      expect(builtOf(result).report.changes.ended.map(({ cause }) => cause)).toEqual(['CATALOG_ENTRIES_DISAGREE']);
    }),
  );

  it.effect('is ALL_OFFERS_WITHHELD, never an empty set, when the only offer disagrees', () =>
    Effect.gen(function* only() {
      const stopped = stoppedOf(yield* runFeed(heureka, configured({ price: '130.00' }), { entries: selected }));
      expect([stopped.reason, stopped.evidence]).toEqual(['ALL_OFFERS_WITHHELD', []]);
      expect(stopped.report?.withheld?.map(({ reason }) => reason)).toEqual(['CATALOG_ENTRIES_DISAGREE']);
    }),
  );

  it.effect('counts every address of disagreeing entries against other offers', () =>
    Effect.gen(function* addresses() {
      const offers = [
        ...configured({ address: 'https://obchod.cz/p/other' }),
        offer(sel(1), { address: 'https://obchod.cz/p/other' }),
        offer(sel(2), page),
        offer(sel(3)),
      ];
      const result = yield* runFeed(heureka, offers, { entries: selected });
      expect(builtOf(result).outcome.itemCount).toBe(1);
      expect(labels(result)).toEqual([
        'CATALOG_ENTRIES_DISAGREE',
        'FORMAT_REFUSED:FIELD_INVALID',
        'FORMAT_REFUSED:FIELD_INVALID',
      ]);
    }),
  );

  it.effect('still stops when one entry is listed twice', () =>
    Effect.gen(function* twice() {
      const once = [offer(sel(1)), offer(sel(2))];
      const configuration = yield* feedConfigurationOf('HEUREKA');
      // The Catalog's traversal lists the first entry again.
      const repeated = [...once.map(({ selection }) => selection), sel(1)];
      const catalog = Layer.effect(
        CatalogOffersPort,
        Effect.gen(function* wrap() {
          const port = yield* CatalogOffersPort;
          return {
            ...port,
            sellableSelections: (...question: Parameters<typeof port.sellableSelections>) =>
              port
                .sellableSelections(...question)
                .pipe(
                  Effect.map((answer) =>
                    Predicate.isTagged(answer, 'FinalPage') ? { ...answer, items: repeated } : answer,
                  ),
                ),
          };
        }),
      );
      const result = yield* buildFeed(buildRequestFor(heureka)).pipe(
        Effect.provide(Layer.provideMerge(catalog, feedBuildLayer(once, configuration))),
        Effect.result,
      );
      expect(stoppedOf(result).code).toBe('DUPLICATE_OFFER');
    }),
  );
});
