import {
  CatalogPublicationSourceRequestSchema,
  CatalogPublicationSourceResponseSchema,
} from '@app/catalog-selection-contracts/catalog-publication-source';
import type {
  CatalogPublicationSourceRequest,
  CatalogPublicationSourceResponse,
} from '@app/catalog-selection-contracts/catalog-publication-source';
import { DateTime, Effect, Layer, Match, Option, Schema } from 'effect';
import { Digest } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { LanguageTagSchema, PublicHttpsUrlSchema, PublicationTenantIdSchema } from '../../../src/domain/identifiers.ts';
import { configuredSelectionOfKey, itemIdentityKey, OfferSelectionSchema } from '../../../src/domain/items.ts';
import { readDescriptiveFacts } from '../../../src/offers/descriptive.ts';
import { OwnerReadAuthority } from '../../../src/owners/authority.ts';
import { catalogAskWith } from '../../../src/owners/clients.ts';
import { catalogCategoriesWith, catalogCategoryConfirmationWith } from '../../../src/owners/catalog/categories.ts';
import { catalogChangesSinceWith } from '../../../src/owners/catalog/changes.ts';
import { catalogOffersWith } from '../../../src/owners/catalog/offers.ts';
import type { CatalogSourceAsk } from '../../../src/owners/catalog/source.ts';
import { CatalogOffersPort } from '../../../src/ports/catalog-offers.ts';
import type { ChangeRead } from '../../../src/ports/change-signals.ts';
import { OpaqueCursorSchema } from '../../../src/ports/outcomes.ts';
import type { OpaqueCursor } from '../../../src/ports/outcomes.ts';
import { OfferTextPort } from '../../../src/ports/offer-text.ts';
import { PublicMediaPort } from '../../../src/ports/public-media.ts';
import { feedContext } from '../domain/fixtures.ts';
import { outcomeLabel } from '../../support/feed-world.fixture.ts';
import { delivery } from '../../support/owner-call-counts.fixture.ts';
import { expectTagged } from '../../support/tagged.ts';

/*
 * The translation of the published Catalog publication Read into port outcomes (#1722, #1729, #1730, #1732). Every
 * answer is decoded by the Catalog's own schema first. The same translation runs against the real Catalog in
 * `scripts/integration/channel-publication-catalog-source.test.mts`.
 */

const id = (digit: number) =>
  `${String(digit).repeat(8)}-${String(digit).repeat(4)}-4${String(digit).repeat(3)}-8${String(digit).repeat(3)}-${String(digit).repeat(12)}`;
const tenantId = id(1);
const productId = id(2);
const variantId = id(3);
const packageRevisionId = id(4);
const categoryId = id(5);

const context = feedContext();
const cs = LanguageTagSchema.make('cs');
const scope = { application: context.application, channel: context.channel, commercial: context.commercial };

const state = {
  basis: { discoveryEpoch: '7', discoveryIncarnation: id(6), publicationEpoch: '9', tenantId },
  observedAt: '2026-12-13T10:00:00.000000Z',
};
const variant = { productId, variantId };
const offer = { ...variant, quantity: { amount: '1', unit: 'ks' } };
const selection = Schema.decodeUnknownSync(OfferSelectionSchema)(offer);

type EncodedResponse = typeof CatalogPublicationSourceResponseSchema.Encoded;
const answer = (response: EncodedResponse): CatalogPublicationSourceResponse =>
  Schema.decodeUnknownSync(CatalogPublicationSourceResponseSchema)(response);
const bare = (kind: 'indeterminate' | 'no_text' | 'not_found' | 'not_sellable' | 'restart' | 'position_lost') =>
  answer({ ...state, kind });
const described = (facts: Partial<Extract<EncodedResponse, { readonly kind: 'described' }>['facts']> = {}) =>
  answer({
    ...state,
    facts: { language: 'cs', name: 'Židle', ...facts },
    kind: 'described',
    selection: offer,
  });

/** A Catalog that answers in the given order, the last answer repeating, and records what it was asked. */
const catalog = (...answers: readonly CatalogPublicationSourceResponse[]) => {
  const asked: CatalogPublicationSourceRequest[] = [];
  const ask: CatalogSourceAsk = (request) =>
    Effect.gen(function* recordRequest() {
      asked.push(yield* Schema.decodeUnknownEffect(CatalogPublicationSourceRequestSchema)(request).pipe(Effect.orDie));
      return answers[Math.min(asked.length, answers.length) - 1] ?? bare('indeterminate');
    });
  return { ask, asked };
};
const refused: CatalogSourceAsk = () =>
  Effect.fail({ failure: 'CatalogPublicationSourceForbiddenProblem', reason: 'NOT_ADMITTED' });

const describeWith = (ask: CatalogSourceAsk, asked = selection) => catalogOffersWith(ask).describeSelection(asked, cs);

describe('Catalog translation: description (#1730)', () => {
  it.effect('asks for the Selection without quantity and states what the Catalog holds, in the asked quantity', () =>
    Effect.gen(function* description() {
      const source = catalog(
        described({
          brandName: 'Značka',
          gtin: { level: 'VARIANT', value: '4006381333931' },
          media: {
            representation: 'ILLUSTRATIVE_PRODUCT',
            resources: [{ moduleId: 'commerce.media', resourceId: id(7), resourceType: 'asset', tenantId }],
          },
          sku: 'S-1',
        }),
      );
      const five = { ...selection, quantity: { amount: '5', unit: 'ks' } };
      const outcome = yield* describeWith(source.ask, five);
      expect(source.asked).toEqual([{ kind: 'describe', language: 'cs', selection: variant }]);
      expectTagged(outcome, 'Usable');
      expect(outcome).toMatchObject({
        evidence: { owner: 'CATALOG', reference: 'commerce.catalog.api.catalog-publication-source:7.9' },
        value: {
          brandName: 'Značka',
          gtin: '4006381333931',
          gtinLevel: 'VARIANT',
          language: 'cs',
          mediaRepresentation: 'ILLUSTRATIVE_PRODUCT',
          name: 'Židle',
          selection: five,
          sku: 'S-1',
        },
      });
    }),
  );

  it.effect('leaves out a text longer than a field holds and refuses a name longer than an item carries', () =>
    Effect.gen(function* bounds() {
      const long = yield* describeWith(
        catalog(described({ brandName: 'b'.repeat(201), description: 'd'.repeat(10_001), sku: 's'.repeat(201) })).ask,
      );
      expectTagged(long, 'Usable');
      expect(long).not.toHaveProperty('value.brandName');
      expect(long).not.toHaveProperty('value.description');
      expect(long).not.toHaveProperty('value.sku');
      const named = yield* describeWith(catalog(described({ name: 'n'.repeat(501) })).ask);
      expectTagged(named, 'Unverifiable', { reason: 'INDETERMINATE' });
    }),
  );

  it.effect('never passes another Unit or another Selection for the asked one', () =>
    Effect.gen(function* identity() {
      const otherUnit = yield* describeWith(catalog(described()).ask, {
        ...selection,
        quantity: { amount: '1', unit: 'm' },
      });
      expectTagged(otherUnit, 'Absent', { reason: 'NOT_SELLABLE' });
      const otherSelection = yield* describeWith(
        catalog(described()).ask,
        yield* Schema.decodeUnknownEffect(OfferSelectionSchema)({
          ...offer,
          packageOptionRevisionId: packageRevisionId,
        }),
      );
      expectTagged(otherSelection, 'Unverifiable', { reason: 'OWNER_CONFLICT' });
    }),
  );

  it.effect('keeps each way of not answering apart', () =>
    Effect.gen(function* refusals() {
      const kinds = ['not_found', 'no_text', 'not_sellable', 'indeterminate', 'position_lost'] as const;
      const [missing, untranslated, unsellable, undecided, unasked] = yield* Effect.all(
        kinds.map((kind) => describeWith(catalog(bare(kind)).ask)),
      );
      expect([missing, untranslated, unsellable]).toMatchObject([
        { reason: 'NOT_FOUND' },
        { reason: 'NOT_FOUND' },
        { reason: 'NOT_SELLABLE' },
      ]);
      expect([undecided, unasked]).toMatchObject([{ reason: 'INDETERMINATE' }, { reason: 'OWNER_CONFLICT' }]);
      expectTagged(yield* describeWith(refused), 'Unverifiable', { reason: 'NOT_ADMITTED' });
    }),
  );

  it.effect('asks a single answer again while the Catalog changes under it, and only so often', () =>
    Effect.gen(function* restarts() {
      const settles = catalog(bare('restart'), bare('restart'), described());
      expectTagged(yield* describeWith(settles.ask), 'Usable');
      expect(settles.asked).toHaveLength(3);
      const restless = catalog(bare('restart'));
      expectTagged(yield* describeWith(restless.ask), 'Unverifiable', { reason: 'INDETERMINATE' });
      expect(restless.asked).toHaveLength(3);
    }),
  );
});

const cursor = { afterProductId: productId, afterVariantId: variantId, basis: state.basis };
const page = (
  unconfirmed: readonly {
    readonly reason: 'NOT_ESTABLISHED' | 'UNIT_NOT_AVAILABLE';
    readonly variantId?: string;
  }[] = [],
  next?: typeof cursor,
  entries = [offer],
) => {
  const encoded = {
    ...state,
    configurable: [],
    entries,
    kind: 'page' as const,
    unconfirmed: unconfirmed.map((entry) => ({ ...variant, ...entry })),
  };
  return answer(next === undefined ? encoded : { ...encoded, next });
};

const listWith = (ask: CatalogSourceAsk, after?: OpaqueCursor) =>
  catalogOffersWith(ask).sellableSelections(scope, cs, after);

const nextOf = (outcome: Effect.Success<ReturnType<typeof listWith>>): Effect.Effect<OpaqueCursor> =>
  Match.value(outcome).pipe(
    Match.tag('MorePages', ({ next }) => Effect.succeed(next)),
    Match.orElse(() => Effect.die('Expected a further page')),
  );

const completenessOf = (outcome: Effect.Success<ReturnType<typeof listWith>>) =>
  Match.value(outcome).pipe(
    Match.tag('FinalPage', ({ completeness }) => completeness._tag),
    Match.orElse(({ _tag }) => _tag),
  );

const fromCatalog = <Value>(read: Effect.Effect<Value>, response: CatalogPublicationSourceResponse) =>
  read.pipe(
    Effect.provideService(OwnerReadAuthority, Option.some({ _tag: 'Delivery', context: { ...delivery, tenantId } })),
    Effect.provideService(FetchHttpClient.Fetch, () =>
      Promise.resolve(Response.json(Schema.encodeSync(CatalogPublicationSourceResponseSchema)(response))),
    ),
  );

describe('Catalog translation: the sellable set (#1722, #1729)', () => {
  it.effect('checks the basis Tenant of even the first empty page and a matching Selection before projection', () =>
    Effect.gen(function* crossedBasis() {
      const ask = catalogAskWith(() =>
        Effect.succeed({
          apiBaseUrl: 'https://catalog.test/api',
          authorization: 'Bearer test' as const,
          compositionRevision: 'composition',
          expiresAt: 0,
        }),
      );
      const empty = page([], undefined, []);
      const foreign = { ...state.basis, tenantId: id(9) };
      expect(completenessOf(yield* fromCatalog(listWith(ask), empty))).toBe('SetComplete');
      expectTagged(yield* fromCatalog(describeWith(ask), described()), 'Usable');
      const crossed = [
        yield* fromCatalog(listWith(ask), { ...empty, basis: foreign }),
        yield* fromCatalog(listWith(ask), { ...page([], { ...cursor, basis: foreign }), basis: foreign }),
        yield* fromCatalog(describeWith(ask), { ...described(), basis: foreign }),
        yield* fromCatalog(describeWith(ask), { ...bare('not_found'), basis: foreign }),
      ];
      for (const result of crossed) {
        expectTagged(result, 'Unverifiable', { reason: 'OWNER_CONFLICT' });
      }
    }),
  );

  it.effect('passes on the Variants the records do not establish, and not those without a Unit', () =>
    Effect.gen(function* unestablished() {
      const source = catalog(page([{ reason: 'UNIT_NOT_AVAILABLE', variantId: id(8) }, { reason: 'NOT_ESTABLISHED' }]));
      expect(yield* listWith(source.ask)).toMatchObject({ notEstablished: [variant] });
    }),
  );

  it.effect('states the set complete only when every entry of every page can be named', () =>
    Effect.gen(function* completeness() {
      const clean = catalog(page([], cursor), page());
      const first = yield* listWith(clean.ask);
      expectTagged(first, 'MorePages');
      expect(completenessOf(yield* listWith(clean.ask, yield* nextOf(first)))).toBe('SetComplete');
      expect(clean.asked).toEqual([
        { kind: 'list', limit: 50 },
        { cursor, kind: 'list', limit: 50 },
      ]);

      // An entry an earlier page could not name leaves the whole set unproven.
      const unnamed = { ...offer, quantity: { amount: '0', unit: offer.quantity.unit } };
      const unsettled = catalog(page([], cursor, [unnamed]), page());
      const next = yield* nextOf(yield* listWith(unsettled.ask));
      expect(completenessOf(yield* listWith(unsettled.ask, next))).toBe('SetNotEstablished');

      const emptyEnd = catalog(page([], cursor, [unnamed]), page([], undefined, []));
      const after = yield* nextOf(yield* listWith(emptyEnd.ask));
      expect(completenessOf(yield* listWith(emptyEnd.ask, after))).toBe('SetNotEstablished');

      // What the Catalog does not sell, whether unfinished or without a Unit, takes nothing from the set.
      const kept = catalog(page([{ reason: 'UNIT_NOT_AVAILABLE' }, { reason: 'NOT_ESTABLISHED' }]));
      expect(completenessOf(yield* listWith(kept.ask))).toBe('SetComplete');
    }),
  );

  it.effect('does not certify a list across different Catalog bases, even without an explicit restart', () =>
    Effect.gen(function* inconsistentPages() {
      for (const change of [
        { tenantId: id(9) },
        { discoveryIncarnation: id(9) },
        { discoveryEpoch: '8' },
        { publicationEpoch: '10' },
      ]) {
        const basis = { ...state.basis, ...change };
        const final = answer({ ...state, basis, configurable: [], entries: [], kind: 'page', unconfirmed: [] });
        const source = catalog(page([], cursor), final);
        const after = yield* nextOf(yield* listWith(source.ask));
        expectTagged(yield* listWith(source.ask, after), 'Unverifiable', { reason: 'OWNER_CONFLICT' });
        const wrongCursor = catalog(page([], { ...cursor, basis }));
        expectTagged(yield* listWith(wrongCursor.ask), 'Unverifiable', { reason: 'OWNER_CONFLICT' });
      }
    }),
  );

  it.effect('does not continue over another state or from a position it did not issue', () =>
    Effect.gen(function* traversal() {
      const restless = catalog(bare('restart'));
      expectTagged(yield* listWith(restless.ask), 'Unverifiable', { reason: 'INDETERMINATE' });
      expect(restless.asked).toHaveLength(3);
      const changed = catalog(page([], cursor), bare('restart'));
      const next = yield* nextOf(yield* listWith(changed.ask));
      expectTagged(yield* listWith(changed.ask, next), 'IncompleteTraversal', { reason: 'CURSOR_EXPIRED' });
      expectTagged(yield* listWith(refused, next), 'Unverifiable', { reason: 'NOT_ADMITTED' });
      const source = catalog(page());
      const foreign = OpaqueCursorSchema.make('not-a-position');
      expectTagged(yield* listWith(source.ask, foreign), 'Unverifiable', { reason: 'OWNER_CONFLICT' });
      expect(source.asked).toEqual([]);
    }),
  );
});

describe('Catalog translation: categories (#1732, #1743)', () => {
  it.effect('states the classification of the asked offer and whether a category exists', () =>
    Effect.gen(function* categories() {
      const request = { scope, selection };
      const source = catalog(answer({ ...state, assignments: [{ categoryId, kind: 'DIRECT' }], kind: 'classified' }));
      const classified = yield* catalogCategoriesWith(source.ask).categoriesOf(request);
      expect(source.asked).toEqual([{ kind: 'classify', selection: variant }]);
      expectTagged(classified, 'Usable');
      expect(classified).toMatchObject({
        value: { answeredFor: request, fact: { assignments: [{ categoryId, kind: 'DIRECT' }] } },
      });
      const confirm = (response: CatalogPublicationSourceResponse) =>
        catalogCategoryConfirmationWith(catalog(response).ask).confirmCategory(categoryId);
      expectTagged(yield* confirm(answer({ ...state, kind: 'category_known' })), 'Usable', {});
      expectTagged(yield* confirm(bare('not_found')), 'Absent', { reason: 'NOT_FOUND' });
      expectTagged(yield* confirm(bare('indeterminate')), 'Unverifiable', { reason: 'INDETERMINATE' });
    }),
  );
});

const read = (feedScope: ChangeRead['scope'], tenant = tenantId): ChangeRead => ({
  application: context.application,
  channel: context.channel,
  owner: 'CATALOG',
  scope: feedScope,
  tenantId: PublicationTenantIdSchema.make(tenant),
});
const changes = (changed: boolean) => answer({ ...state, changed, kind: 'changes' });

describe('A named configuration as an offer to ask about (#1729)', () => {
  it('is read back from its identity key with every choice, value and Unit, and from no other key', () => {
    const configured = Schema.decodeUnknownSync(OfferSelectionSchema)({
      ...offer,
      configuration: {
        choices: [
          { choiceKey: 'width|cm', unitId: id(8), value: '12.5' },
          { choiceKey: 'mount', value: 'A %7C B' },
        ],
        meaningRevisionId: id(7),
      },
      configurationRevisionId: id(9),
    });
    const key = itemIdentityKey({ _tag: 'OfferItem', selection: configured });
    const decoded = Option.getOrThrow(configuredSelectionOfKey(key));
    expect(itemIdentityKey({ _tag: 'OfferItem', selection: decoded })).toBe(key);
    expect(decoded).toMatchObject({ configurationRevisionId: id(7), quantity: offer.quantity, variantId });
    const unconfigured = itemIdentityKey({ _tag: 'OfferItem', selection });
    for (const other of [unconfigured, 'offer', '%', `${key}|extra`]) {
      expect(Option.isNone(configuredSelectionOfKey(other))).toBe(true);
    }
  });
});

describe('Catalog translation: change coverage (#1722)', () => {
  it.effect('signals the application once, on the Tenant scope, and resumes from the answered state', () =>
    Effect.gen(function* signals() {
      const source = catalog(changes(true), changes(false));
      const since = catalogChangesSinceWith(source.ask);
      const first = yield* since(read('TENANT'));
      expectTagged(first, 'Usable');
      expect(first).toMatchObject({
        value: { signals: [{ owner: 'CATALOG', scope: { _tag: 'ChangedApplication' } }] },
      });
      const resume = yield* Match.value(first).pipe(
        Match.tag('Usable', ({ value }) => Effect.fromNullishOr(value.resume)),
        Match.orElse(() => Effect.die('Expected a position')),
      );
      const second = yield* since(read('TENANT'), resume);
      expect(second).toMatchObject({ value: { signals: [] } });
      expect(source.asked).toEqual([{ kind: 'changes' }, { kind: 'changes', since: { basis: state.basis } }]);
      const channelScope = yield* catalogChangesSinceWith(catalog(changes(true)).ask)(read('CHANNEL'));
      expect(channelScope).toMatchObject({ value: { signals: [] } });
    }),
  );

  it.effect('reports a lost position and refuses an answer for another Tenant', () =>
    Effect.gen(function* positions() {
      const lost = yield* catalogChangesSinceWith(catalog(bare('position_lost')).ask)(read('TENANT'));
      expectTagged(lost, 'SignalPositionLost');
      const foreign = yield* catalogChangesSinceWith(catalog(changes(true)).ask)(read('TENANT', id(9)));
      expectTagged(foreign, 'Unverifiable', { reason: 'OWNER_CONFLICT' });
    }),
  );
});

const czechText = { description: 'Židle.', language: 'cs' };

/** The descriptive facts of one offer over the translation, with a media owner that grants an image. */
const feedFactsFor = Effect.fnUntraced(function* feedFactsFor(packagingLevel: 'PACKAGE' | 'VARIANT', text = czechText) {
  const inputs = yield* Layer.build(
    Layer.mergeAll(
      Layer.succeed(
        CatalogOffersPort,
        catalogOffersWith(
          catalog(
            described({
              ...text,
              gtin: { level: packagingLevel, value: '4006381333931' },
              media: {
                representation: 'ILLUSTRATIVE_PRODUCT',
                resources: [{ moduleId: 'commerce.media', resourceId: id(7), resourceType: 'asset', tenantId }],
              },
            }),
          ).ask,
        ),
      ),
      Layer.succeed(OfferTextPort, {
        approvedText: () =>
          Effect.succeed({
            _tag: 'Absent' as const,
            evidence: {
              contractVersion: '1',
              observedAt: DateTime.makeUnsafe(state.observedAt),
              owner: 'CONTENT' as const,
              reference: 'test-text',
            },
            reason: 'NOT_FOUND' as const,
          }),
      }),
      Layer.succeed(PublicMediaPort, {
        publicImage: (request) =>
          Effect.succeed({
            _tag: 'Usable' as const,
            evidence: {
              contractVersion: '1',
              observedAt: DateTime.makeUnsafe(state.observedAt),
              owner: 'CATALOG' as const,
              reference: 'test-image',
            },
            value: {
              answeredFor: request,
              fact: { url: PublicHttpsUrlSchema.make('https://cdn.example.cz/chair.jpg') },
            },
          }),
      }),
      Digest.layerWebCrypto,
    ),
  );
  return yield* readDescriptiveFacts({ scope, selection }, cs, {
    descriptionRequired: false,
    imageRequired: false,
  }).pipe(Effect.provideContext(inputs));
});

describe('Catalog facts as feed facts (#1730)', () => {
  it.effect('withholds a German Catalog description returned for a Czech request', () =>
    Effect.gen(function* mismatch() {
      expect(
        outcomeLabel(yield* Effect.result(feedFactsFor('VARIANT', { description: 'Ein Stuhl.', language: 'de' }))),
      ).toBe('WITHHELD DESCRIPTION_LANGUAGE_MISMATCH');
    }),
  );

  it.effect("never publishes another packaging level's GTIN and marks an illustrative image", () =>
    Effect.gen(function* levels() {
      const exact = yield* feedFactsFor('VARIANT');
      expect(exact.facts.gtin).toBe('4006381333931');
      expect(exact.notes.map(({ field }) => field)).toEqual(['image']);
      const packageLevel = yield* feedFactsFor('PACKAGE');
      expect(packageLevel.facts.gtin).toBeUndefined();
      expect(packageLevel.notes.map(({ field }) => field)).toEqual(['gtin', 'image']);
    }),
  );
});
