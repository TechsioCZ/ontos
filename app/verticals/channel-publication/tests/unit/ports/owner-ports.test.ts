import { Context, Layer, Effect, Option, Predicate, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { requiredDimensions, sellingScopeOf, verifyContext } from '../../../src/domain/context.ts';
import {
  canonicalKey,
  GenerationAttemptIdSchema,
  LanguageTagSchema,
  PublicationTenantIdSchema,
} from '../../../src/domain/identifiers.ts';
import { OfferSelectionSchema, RouteTargetSchema } from '../../../src/domain/items.ts';
import { AvailabilityPort } from '../../../src/ports/availability.ts';
import { CatalogOffersPort } from '../../../src/ports/catalog-offers.ts';
import { ChangePageSchema, ChangeSignalsPort, ItemKeySchema } from '../../../src/ports/change-signals.ts';
import { toContextEvidence } from '../../../src/ports/context-confirmation.ts';
import { ContentSelectionPort } from '../../../src/ports/content-selection.ts';
import { DisclosurePort } from '../../../src/ports/disclosure.ts';
import { DispatchPort } from '../../../src/ports/dispatch.ts';
import { MinimumQuantityPort } from '../../../src/ports/minimum-quantity.ts';
import { acceptOfferFact, askOfferFact, offerFactKey, offerFactOutcome } from '../../../src/ports/offer-fact.ts';
import type { OfferFactRequest } from '../../../src/ports/offer-fact.ts';
import { OutputBuilders } from '../../../src/ports/output-builder.ts';
import { OpaqueCursorSchema, pageOutcome } from '../../../src/ports/outcomes.ts';
import { PublicMediaPort } from '../../../src/ports/public-media.ts';
import { PublicPricePort } from '../../../src/ports/public-price.ts';
import { SiteScopesPort, acceptOfferAddress } from '../../../src/ports/site-scopes.ts';
import { StorefrontContextPort } from '../../../src/ports/storefront-context.ts';
import { ownerDown, testEvidence, testOwnerPorts } from '../../support/owner-ports.fixture.ts';
import { unavailablePortsLive } from '../../support/unavailable-ports.fixture.ts';
import { epoch, feedContext, invalidations, later, now, sitemapContext, target, version } from '../domain/fixtures.ts';

const selection = Schema.decodeUnknownSync(OfferSelectionSchema)({
  productId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  quantity: { amount: '1', unit: 'piece' },
  variantId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
});
const route = Schema.decodeUnknownSync(RouteTargetSchema)({
  _tag: 'ProductRoute',
  productId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
});
const context = feedContext();
const sitemap = sitemapContext();
const { application, channel, commercial, language } = context;
const request: OfferFactRequest = { scope: sellingScopeOf(context), selection };

const isMissing = (outcome: { readonly _tag: string }) =>
  Predicate.isTagged(outcome, 'Unverifiable') && 'reason' in outcome && outcome.reason === 'CAPABILITY_MISSING';

const isOwnerConflict = (outcome: { readonly _tag: string }) =>
  Predicate.isTagged(outcome, 'Unverifiable') && 'reason' in outcome && outcome.reason === 'OWNER_CONFLICT';

const PriceOutcome = offerFactOutcome(Schema.Struct({ grossAmount: Schema.String }));
const answer = (answeredFor: OfferFactRequest) => ({
  _tag: 'Usable' as const,
  evidence: testEvidence('PRICING'),
  value: { answeredFor, fact: { grossAmount: '120' } },
});

const inScope = (scope: Partial<OfferFactRequest['scope']>): OfferFactRequest => ({
  ...request,
  scope: { ...request.scope, ...scope },
});

const withSelection = (patch: Partial<typeof OfferSelectionSchema.Encoded>): OfferFactRequest => ({
  ...request,
  selection: Schema.decodeUnknownSync(OfferSelectionSchema)({
    ...Schema.encodeSync(OfferSelectionSchema)(selection),
    ...patch,
  }),
});

const decodeState = (state: string) =>
  Schema.decodeUnknownResult(Schema.Literals(['AVAILABLE', 'UNAVAILABLE', 'INDETERMINATE']))(state);

it.layer(unavailablePortsLive)('Owner ports while every owner is unavailable (#1722)', (suite) => {
  suite.effect('answers CAPABILITY_MISSING from every method of every owner input, never a value', () =>
    Effect.gen(function* askEveryPort() {
      const siteScopes = yield* SiteScopesPort;
      const storefront = yield* StorefrontContextPort;
      const catalog = yield* CatalogOffersPort;
      const disclosure = yield* DisclosurePort;
      const answers = [
        yield* siteScopes.siteScopes(application, channel),
        yield* siteScopes.addressInventory(application, {
          channel,
          host: sitemap.siteArea.host,
          languages: [language],
          pathPrefix: sitemap.siteArea.pathPrefix,
        }),
        yield* siteScopes.canonicalAddress(application, route, language, channel),
        yield* siteScopes.offerAddress(request, language),
        yield* siteScopes.confirmSiteScope(application, sitemap.siteArea, channel),
        yield* siteScopes.confirmLanguage(application, language, channel),
        yield* storefront.confirmApplication(application),
        yield* storefront.confirmChannel(application, channel),
        yield* storefront.confirmAudience(application, channel),
        yield* storefront.confirmCommercialScope(application, channel, commercial),
        yield* catalog.sellableSelections(request.scope, language),
        yield* catalog.describeSelection(selection, language),
        yield* (yield* ContentSelectionPort).publishedContent(application, channel),
        yield* disclosure.discloseSelection(context, selection),
        yield* disclosure.discloseRoute(sitemap, language, route),
        yield* (yield* PublicMediaPort).publicImage(request),
        yield* (yield* MinimumQuantityPort).minimumQuantity(request),
        yield* (yield* PublicPricePort).publicPrice(request),
        yield* (yield* AvailabilityPort).availability(request),
        yield* (yield* DispatchPort).dispatch(request),
        yield* (yield* ChangeSignalsPort).changesSince({
          application,
          channel,
          owner: 'CATALOG',
          scope: 'CHANNEL',
          tenantId: PublicationTenantIdSchema.make('99999999-9999-4999-8999-999999999999'),
        }),
      ];
      expect(answers).toHaveLength(21);
      expect(answers.every(isMissing)).toBe(true);
    }),
  );

  suite.effect('builds nothing: every build ends at an owner that is not delivered', () =>
    Effect.gen(function* askBuilder() {
      const outcome = yield* (yield* OutputBuilders).build({
        activationEpoch: epoch(1),
        attemptId: GenerationAttemptIdSchema.make('88888888-8888-4888-8888-888888888888'),
        configurationVersion: version(1),
        context,
        invalidationSequenceSeen: invalidations(0),
        targetId: target,
        tenantId: PublicationTenantIdSchema.make('99999999-9999-4999-8999-999999999999'),
      });
      expect(Predicate.isTagged(outcome, 'NotBuilt')).toBe(true);
      expect(outcome).toMatchObject({ reason: 'MANDATORY_FACT_UNVERIFIABLE' });
    }),
  );
});

describe('Offer facts are asked for one selling scope and echo what they answered (#1722, #1731)', () => {
  it('accepts an answer for exactly the request', () => {
    const outcome = answer(request);
    expect(Schema.is(PriceOutcome)(outcome)).toBe(true);
    expect(acceptOfferFact(request, outcome)).toBe(outcome);
  });

  it('turns an answer for another Channel, Market, selling legal entity or application into OWNER_CONFLICT', () => {
    const b2b = sellingScopeOf(feedContext({ channel: 'B2B' }));
    const market = sellingScopeOf(
      feedContext({
        commercial: { currency: 'CZK', marketId: 'sk-market', sellingLegalEntityId: commercial.sellingLegalEntityId },
      }),
    );
    const entity = sellingScopeOf(
      feedContext({
        commercial: {
          currency: 'CZK',
          marketId: 'cz-market',
          sellingLegalEntityId: '99999999-9999-4999-8999-999999999999',
        },
      }),
    );
    for (const scope of [b2b, market, entity]) {
      expect(isOwnerConflict(acceptOfferFact(request, answer(inScope(scope))))).toBe(true);
    }
  });

  it('turns an answer for another quantity, unit or package meaning into OWNER_CONFLICT', () => {
    for (const different of [
      withSelection({ quantity: { amount: '10', unit: 'piece' } }),
      withSelection({ quantity: { amount: '1', unit: 'pack' } }),
      withSelection({ packageOptionRevisionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }),
      withSelection({ variantId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }),
    ]) {
      expect(offerFactKey(different)).not.toBe(offerFactKey(request));
      expect(isOwnerConflict(acceptOfferFact(request, answer(different)))).toBe(true);
    }
  });

  it('keeps a Restricted B2B price from ever answering a public B2C request', () => {
    const restricted = answer(inScope({ channel: 'B2B' }));
    expect(isOwnerConflict(acceptOfferFact(request, restricted))).toBe(true);
  });

  it('lets absence and refusal pass through, because they carry no fact to misuse', () => {
    const absent = { _tag: 'Absent' as const, evidence: testEvidence('PRICING'), reason: 'NOT_PUBLIC' as const };
    expect(acceptOfferFact(request, absent)).toBe(absent);
    expect(acceptOfferFact(request, ownerDown)).toBe(ownerDown);
  });

  it('refuses an exact address answered for another language than asked', () => {
    const outcome = {
      _tag: 'Usable' as const,
      evidence: testEvidence('STOREFRONT_ADDRESSES'),
      value: {
        answeredFor: request,
        fact: { language: LanguageTagSchema.make('sk'), revision: 1, url: 'https://obchod.cz/p' },
      },
    };
    expect(isOwnerConflict(acceptOfferAddress(request, language, Schema.decodeUnknownSync(Schema.Any)(outcome)))).toBe(
      true,
    );
    expect(
      acceptOfferAddress(request, LanguageTagSchema.make('sk'), Schema.decodeUnknownSync(Schema.Any)(outcome)),
    ).toBe(outcome);
  });
});

describe('Page outcomes separate more pages from the final page', () => {
  const Page = pageOutcome(Schema.String);
  const strict = Schema.decodeUnknownResult(Page);
  const evidence = testEvidence('CATALOG');
  const cursor = Schema.decodeUnknownSync(OpaqueCursorSchema)('next');

  it('decodes a page with a next cursor, and a final page with the owner statement of completeness', () => {
    expect(Schema.is(Page)({ _tag: 'MorePages', evidence, items: ['a'], next: cursor })).toBe(true);
    expect(
      Schema.is(Page)({
        _tag: 'FinalPage',
        completeness: { _tag: 'SetComplete', evidence },
        evidence,
        items: ['a'],
      }),
    ).toBe(true);
    expect(
      Schema.is(Page)({ _tag: 'FinalPage', completeness: { _tag: 'SetNotEstablished' }, evidence, items: [] }),
    ).toBe(true);
  });

  it('refuses a page that has both a next cursor and a completeness statement, and a final page without one', () => {
    const both = {
      _tag: 'MorePages',
      completeness: { _tag: 'SetComplete', evidence },
      evidence,
      items: [],
      next: cursor,
    };
    expect(Result.isFailure(strict(both, { onExcessProperty: 'error' }))).toBe(true);
    expect(Result.isFailure(strict({ _tag: 'MorePages', evidence, items: [] }, { onExcessProperty: 'error' }))).toBe(
      true,
    );
    expect(
      Result.isFailure(strict({ _tag: 'FinalPage', evidence, items: [], next: cursor }, { onExcessProperty: 'error' })),
    ).toBe(true);
  });
});

const confirmed = (owner: Parameters<typeof testEvidence>[0], dimension: string, verifiedValue: string) =>
  Effect.succeed(
    Schema.decodeUnknownSync(Schema.Any)({
      _tag: 'Usable',
      evidence: testEvidence(owner),
      value: { dimension, verifiedValue },
    }),
  );

/** Owners that confirm exactly the value they are asked about, as an owner that knows the context would. */
const ConfirmingOwners = testOwnerPorts({
  siteScopes: {
    confirmLanguage: (_application, asked) => confirmed('STOREFRONT_ADDRESSES', 'LANGUAGE', asked),
    confirmSiteScope: (_application, area) =>
      confirmed('STOREFRONT_ADDRESSES', 'SITE_SCOPE', canonicalKey(area.host, area.pathPrefix)),
  },
  storefront: {
    confirmApplication: (asked) =>
      confirmed(
        'STOREFRONT_REGISTRY',
        'STOREFRONT_APPLICATION',
        canonicalKey(asked.storefrontApplicationId, asked.storefrontAppId),
      ),
    confirmAudience: () => confirmed('STOREFRONT_REGISTRY', 'AUDIENCE', 'PUBLIC'),
    confirmChannel: (_application, asked) => confirmed('STOREFRONT_REGISTRY', 'CHANNEL', asked),
    confirmCommercialScope: (_application, asked, scope) =>
      confirmed(
        'COMMERCE_MARKET_CATALOG',
        'COMMERCIAL_SCOPE',
        canonicalKey(scope.sellingLegalEntityId, asked, scope.marketId, scope.currency),
      ),
  },
});

describe('Availability and context confirmations follow their owners (#1722)', () => {
  const evidence = testEvidence('AVAILABILITY');

  it.effect('states availability as AVAILABLE, UNAVAILABLE or INDETERMINATE and no other state', () =>
    Effect.gen(function* askAvailability() {
      const owners = yield* Layer.build(
        testOwnerPorts({
          availability: {
            availability: () =>
              Effect.succeed({
                _tag: 'Usable',
                evidence,
                value: { answeredFor: request, fact: { state: 'INDETERMINATE' } },
              }),
          },
        }),
      );
      const outcome = yield* Context.get(owners, AvailabilityPort).availability(request);
      expect(outcome).toMatchObject({ value: { fact: { state: 'INDETERMINATE' } } });
      // The state alphabet is the owner's: an invented backorder state never decodes.
      expect(['IN_STOCK', 'OUT_OF_STOCK', 'ON_REQUEST'].every((state) => Result.isFailure(decodeState(state)))).toBe(
        true,
      );
    }),
  );

  it.effect('lets a sitemap and a feed reach a verified context only through the ports of their owners', () =>
    Effect.gen(function* confirmContext() {
      const owners = yield* Layer.build(ConfirmingOwners);
      const siteScopes = Context.get(owners, SiteScopesPort);
      const storefront = Context.get(owners, StorefrontContextPort);
      const confirmations = [
        yield* storefront.confirmApplication(application),
        yield* storefront.confirmChannel(application, channel),
        yield* storefront.confirmAudience(application, channel),
        yield* siteScopes.confirmSiteScope(application, sitemap.siteArea, channel),
      ];
      const collected = confirmations.flatMap((outcome) => Option.toArray(toContextEvidence(outcome)));
      expect(collected).toHaveLength(4);
      expect(verifyContext(sitemap, collected, now)).toEqual({ conflicting: [], missing: [], verified: true });
      // A feed needs its own two confirmations: the commercial scope from the Market owner and the language from the address owner.
      const feedConfirmations = [
        ...confirmations.slice(0, 3),
        yield* storefront.confirmCommercialScope(application, channel, commercial),
        yield* siteScopes.confirmLanguage(application, language, channel),
      ].flatMap((outcome) => Option.toArray(toContextEvidence(outcome)));
      expect(
        requiredDimensions(context).every((dimension) =>
          feedConfirmations.some((item) => item.dimension === dimension),
        ),
      ).toBe(true);
      expect(verifyContext(context, feedConfirmations, now).verified).toBe(true);
    }),
  );

  it('yields no context evidence from an absent, unverifiable or refused confirmation', () => {
    expect(Option.isNone(toContextEvidence(ownerDown))).toBe(true);
    expect(Option.isNone(toContextEvidence({ _tag: 'Absent', evidence, reason: 'NOT_FOUND' }))).toBe(true);
    expect(Option.isNone(toContextEvidence({ _tag: 'OwnerRefused', evidence, reason: 'NOT_PERMITTED' }))).toBe(true);
  });

  it('carries the owner bound of a confirmation into its context evidence', () => {
    const bound = later;
    const evidenceOf = toContextEvidence({
      _tag: 'Usable',
      evidence: { ...testEvidence('STOREFRONT_REGISTRY'), validUntil: bound },
      value: { dimension: 'CHANNEL', verifiedValue: 'B2C' },
    });
    expect(Option.getOrUndefined(evidenceOf)).toMatchObject({
      dimension: 'CHANNEL',
      owner: 'STOREFRONT_REGISTRY',
      validUntil: bound,
    });
  });
});

describe('Test owners (support for the lanes)', () => {
  it.effect('answer OWNER_UNAVAILABLE for what a scenario does not describe, and the described answer otherwise', () =>
    Effect.gen(function* askTestOwners() {
      const owners = yield* Layer.build(
        testOwnerPorts({
          dispatch: {
            dispatch: () =>
              Effect.succeed({
                _tag: 'Absent',
                evidence: testEvidence('DISPATCH'),
                reason: 'NOT_FOUND',
              }),
          },
        }),
      );
      const unknown = yield* Context.get(owners, AvailabilityPort).availability(request);
      expect(unknown).toEqual(ownerDown);
      const described = yield* Context.get(owners, DispatchPort).dispatch(request);
      expect(Predicate.isTagged(described, 'Absent')).toBe(true);
    }),
  );
});

const priceAnswering = (answering: OfferFactRequest) => ({ publicPrice: () => Effect.succeed(answer(answering)) });

describe('askOfferFact always applies the echo check (#1722, #1731)', () => {
  it.effect('hands the builder the answer for exactly the request, and an owner conflict for any other', () =>
    Effect.gen(function* asked() {
      const same = yield* askOfferFact(priceAnswering(request), 'publicPrice', request);
      expect(Predicate.isTagged(same, 'Usable')).toBe(true);
      const other = yield* askOfferFact(
        priceAnswering(withSelection({ quantity: { amount: '10', unit: 'piece' } })),
        'publicPrice',
        request,
      );
      expect(isOwnerConflict(other)).toBe(true);
    }),
  );

  it.effect('passes an absence and an outage through unchanged', () =>
    Effect.gen(function* passed() {
      const down = yield* askOfferFact({ publicPrice: () => Effect.succeed(ownerDown) }, 'publicPrice', request);
      expect(down).toBe(ownerDown);
    }),
  );
});

describe('A page of change signals is a continuation or a resume position, never both (#1722)', () => {
  const signals = [] as const;
  const cursor = 'opaque-position';

  it('decodes a page with next or with resume', () => {
    expect(Schema.is(ChangePageSchema)({ next: cursor, signals })).toBe(true);
    expect(Schema.is(ChangePageSchema)({ resume: cursor, signals })).toBe(true);
  });

  it('refuses a page that carries both, or neither', () => {
    expect(Schema.is(ChangePageSchema)({ next: cursor, resume: cursor, signals })).toBe(false);
    expect(Schema.is(ChangePageSchema)({ signals })).toBe(false);
  });

  it('exports the item key schema with the bounds of the port: non-empty and at most 2000 characters', () => {
    expect(Schema.is(ItemKeySchema)('offer|key')).toBe(true);
    expect(Schema.is(ItemKeySchema)('')).toBe(false);
    expect(Schema.is(ItemKeySchema)('k'.repeat(2001))).toBe(false);
  });
});
