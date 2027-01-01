// The two homepage section reads (#2466) against stand-ins of the other owners: what a guest sees, what staff are told
// when an owner does not answer, and how the questions are batched.
import { HomepageSectionSchema } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import {
  HomepageSectionsPreviewRequestSchema,
  ResolvedHomepageSectionsRequestSchema,
} from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import type { HomepageSectionCard } from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import { currentAvailabilitySetOperation } from '@app/availability-contracts/current-availability-set';
import { publicationAvailabilityOperation } from '@app/availability-contracts/publication-availability';
import { productPageOperation } from '@app/catalog/api/product-page';
import { ReadPermissionDenied, TrustedClock, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { AnyReadOperationRef, CallOutcome, DeclaredCall } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { ExecutionStandInAnswers } from '@app/core-runtime/testing/sdk';
import { currentStorefrontApplicationOperation } from '@app/storefront-registry-contracts/current-storefront-application';
import { publicationDisclosureOperation } from '@app/assortment-contracts/publication-disclosure';
import { storefrontProductListingOperation } from '@app/assortment-storefront-contracts/storefront-product-listing';
import { ProductSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import {
  homepageSectionsPreviewCalls,
  runHomepageSectionsPreview,
} from '../../src/api/homepage-sections-preview.read.ts';
import {
  resolvedHomepageSectionsCalls,
  runResolvedHomepageSections,
} from '../../src/api/resolved-homepage-sections.read.ts';
import { merchandiseRuntimeManifest } from '../../vertical.runtime-declaration.ts';
import type { HomepageSectionStore, HomepageVariant } from '../../src/services/homepage-sections/resolver/ports.ts';

const NOON = '2026-12-30T12:00:00.000Z';
const SHOP = 'akros-storefront';
const marketId = '6a000000-0000-4000-8000-0000000000a1';
const tenantId = '6a000000-0000-4000-8000-0000000000a2';
const seller = '6a000000-0000-4000-8000-0000000000a3';
const applicationId = '6a000000-0000-4000-8000-0000000000a4';
const unitId = '6a000000-0000-4000-8000-0000000000a5';
const hex = (index: number) => index.toString(16).padStart(4, '0');
const productOf = (index: number) => `6b000000-0000-4000-8000-00000000${hex(index)}`;
const variantOf = (index: number) => `6c000000-0000-4000-8000-00000000${hex(index)}`;
const indexOf = (id: string) => Number.parseInt(id.slice(-4), 16);

const links = Schema.decodeUnknownSync(
  Schema.Struct({
    catalogProductId: ProductSchema.fields.catalogProductId,
    catalogVariantId: ProductSchema.fields.catalogVariantId,
  }),
);
const decodeSection = Schema.decodeUnknownSync(HomepageSectionSchema);
type Settings = (typeof HomepageSectionSchema.Encoded)['settings'];
const section = (number: number, selection: Settings['selection'], settings: Partial<Settings> = {}, active = true) =>
  decodeSection({
    active,
    createdAt: NOON,
    id: `6a000000-0000-4000-8000-00000000000${number}`,
    position: number,
    revision: 1,
    settings: { domains: [SHOP], maximumCards: 8, name: `Sekce ${number}`, selection, validity: {}, ...settings },
    updatedAt: NOON,
  });
const manual = (...indexes: readonly number[]): Settings['selection'] => ({
  items: indexes.map((index, at) => ({
    position: at + 1,
    variant: { productId: `p${index}`, variantId: `v${index}` },
  })),
  mode: 'manual',
});
const newest: Settings['selection'] = { automatic: { filters: {}, sort: { by: 'newest' } }, mode: 'automatic' };

const refOf = (index: number) => {
  const { selection } = section(1, manual(index)).settings;
  const [item] = selection.mode === 'manual' ? selection.items : [];
  if (item === undefined) {
    throw new Error('A manual selection keeps its item');
  }
  return item.variant;
};
const variant = (index: number, minimumOrderableQuantity = 1): HomepageVariant => ({
  ...links({ catalogProductId: productOf(index), catalogVariantId: variantOf(index) }),
  categoryIds: [],
  createdAt: DateTime.makeUnsafe(NOON),
  discountable: false,
  flags: [],
  inheritedParameters: [],
  minimumOrderableQuantity,
  parameters: [],
  productName: `Šroub ${index}`,
  productSlug: `sroub-${index}`,
  shopPrice: { currency: 'CZK', grossMinor: 1210, netMinor: 1000, unit: 'ks' },
  unit: 'ks',
  variant: refOf(index),
  variantCode: `V${hex(index)}`,
});

const storeOf = (
  sections: readonly (typeof HomepageSectionSchema.Type)[],
  catalogue: readonly HomepageVariant[],
): HomepageSectionStore => ({
  catalogue: {
    byIds: (asked) => {
      const wanted = new Set(asked);
      return Effect.succeed(catalogue.filter((entry) => wanted.has(entry.variant.variantId)));
    },
    candidates: () => Effect.succeed({ variants: catalogue }),
    priceRange: (range) => Effect.succeed(Option.some(range)),
  },
  sales: { rank: () => Effect.succeed({ status: 'unavailable' }) },
  sections: { list: Effect.succeed(sections) },
});

const ok = <Output>(value: Output): CallOutcome<Output> => ({ _tag: 'Ok', value });
const down: CallOutcome<never> = { _tag: 'Unavailable', reason: 'down', retryable: true };
const silent = () => Effect.succeed(down);
const catalogRef = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});

const application: ExecutionStandInAnswers<typeof resolvedHomepageSectionsCalls>['application'] = (input) =>
  Schema.decodeUnknownEffect(currentStorefrontApplicationOperation.response)({
    allowedChannels: ['B2C'],
    allowedOrigins: [],
    effectiveAt: NOON,
    effectiveInterval: { effectiveFrom: '2026-01-01T00:00:00.000Z' },
    lifecycle: 'ACTIVE',
    observedAt: NOON,
    outcome: 'CURRENT',
    ownerRevision: '1',
    requestedChannel: input.requestedChannel,
    storefrontAppId: input.storefrontAppId,
    storefrontApplicationId: applicationId,
    tenantId,
  }).pipe(Effect.orDie, Effect.map(ok));

const products: ExecutionStandInAnswers<typeof resolvedHomepageSectionsCalls>['products'] = ({ productIds = [] }) =>
  Schema.decodeUnknownEffect(productPageOperation.response)({
    count: productIds.length,
    items: productIds.map((id) => ({
      categories: [],
      lifecycle: 'ACTIVE',
      localized: { kind: 'MISSING_TRANSLATION', requestedLocale: 'cs' },
      media: [],
      productRef: catalogRef('commerce.catalog.product', id),
      revision: 1,
      variants: [
        {
          lifecycle: 'ACTIVE',
          localized: { kind: 'MISSING_TRANSLATION', requestedLocale: 'cs' },
          options: [],
          unit: { label: 'ks', unitId },
          variantRef: catalogRef('commerce.catalog.variant', variantOf(indexOf(id))),
        },
      ],
    })),
  }).pipe(Effect.orDie, Effect.map(ok));

/** Pieces in stock by variant; 1000 when not stated. */
type Stock = Readonly<Record<number, number>>;
const coverage = (stock: Stock, variantId: string, required: string) => {
  const amount = stock[indexOf(variantId)] ?? 1000;
  const shortage = amount === 0 ? ('SOLD_OUT' as const) : ('INSUFFICIENT' as const);
  return { amount: String(amount), coverage: amount >= Number(required) ? ('COVERED' as const) : shortage };
};

const storefrontAnswers = (
  stock: Stock = {},
  hidden: ReadonlySet<number> = new Set(),
): ExecutionStandInAnswers<typeof resolvedHomepageSectionsCalls> => ({
  application,
  products,
  stock: ({ contextResolutionRef, items }) =>
    Schema.decodeUnknownEffect(currentAvailabilitySetOperation.response)({
      evaluatedAt: NOON,
      items: items.map(({ requiredAmount = '1', selection, unitRef }) => {
        const answer = coverage(stock, selection.variantRef.resourceId, requiredAmount);
        return {
          available: { amount: answer.amount, unitRef },
          coverage: answer.coverage,
          requiredAmount,
          selection,
          state: answer.coverage === 'SOLD_OUT' ? 'OUT_OF_STOCK' : 'IN_STOCK',
          unitRef,
        };
      }),
      purchasingContext: {
        contextRef: contextResolutionRef,
        contextRevision: '1',
        scope: { channelId: 'B2C', legalEntityId: seller, marketId, tenantId },
        verificationRef: 'verified',
      },
    }).pipe(Effect.orDie, Effect.map(ok)),
  visibility: ({ productIds }) =>
    Schema.decodeUnknownEffect(storefrontProductListingOperation.response)({
      channel: 'B2C',
      disclosableProductIds: productIds.filter((id) => !hidden.has(indexOf(id))),
      marketId,
      outcome: 'EVALUATED',
    }).pipe(Effect.orDie, Effect.map(ok)),
});

const scope = (trusted: { readonly trustedStorefrontId?: string }) => ({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    authContextRef: 'session:test',
    authMethod: 'session',
    legalEntityId: seller,
    principalId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    tenantId,
    ...trusted,
  }),
  correlationId: 'homepage-sections',
});
const atNoon = <Value, Failure, Requirements>(read: Effect.Effect<Value, Failure, Requirements>, at = NOON) =>
  TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(at))).pipe(
    Effect.andThen(read),
    Effect.provideService(TrustedClock, DateTime.now),
  );

const callsOf = (steps: readonly { readonly kind: string; readonly name?: string }[]) =>
  steps.flatMap(({ name }) => name ?? []).toSorted();

const guest = { customer: { kind: 'guest' }, domain: SHOP, marketId } as const;
type Asked = Partial<typeof ResolvedHomepageSectionsRequestSchema.Encoded>;
const show = (
  store: HomepageSectionStore,
  answers: ExecutionStandInAnswers<typeof resolvedHomepageSectionsCalls> = storefrontAnswers(),
  asked: Asked = {},
  at = NOON,
) => {
  const standIn = makeExecutionStandIn(resolvedHomepageSectionsCalls, {
    answers,
    operationAt: DateTime.makeUnsafe(at),
    services: () => ({ open: () => Effect.succeed(store) }),
  });
  return Schema.decodeEffect(ResolvedHomepageSectionsRequestSchema)({
    ...guest,
    contextResolutionRef: 'guest-context',
    ...asked,
  }).pipe(
    Effect.flatMap((input) =>
      runResolvedHomepageSections(input, { ...standIn, scope: scope({ trustedStorefrontId: SHOP }) }),
    ),
    Effect.map(({ result }) => ({ calls: callsOf(standIn.steps), result, steps: standIn.steps })),
    (read) => atNoon(read, at),
  );
};
const ids = (cards: readonly HomepageSectionCard[]) => cards.map((card) => String(card.variant.variantId));
const shown = ({ sections }: { readonly sections: readonly { readonly cards: readonly HomepageSectionCard[] }[] }) =>
  sections.map(({ cards }) => ids(cards));

it('declares a manifest requirement for every owner call', () => {
  const calls = [homepageSectionsPreviewCalls, resolvedHomepageSectionsCalls].flatMap((declared) =>
    Object.values<DeclaredCall<AnyReadOperationRef>>(declared),
  );
  const called = calls.map(({ operation, requirementKey }) => [requirementKey, operation.provider] as const);
  const required = merchandiseRuntimeManifest.requirements?.operations.map(
    ({ key, provider }) => [key, provider] as const,
  );
  expect(new Map(required)).toEqual(new Map(called));
});

it.effect('shows a guest the stocked visible variants and drops a section without any', () =>
  Effect.gen(function* guestSections() {
    const store = storeOf(
      [section(1, manual(1, 2, 3, 4)), section(2, manual(2))],
      [variant(1), variant(2), variant(3, 10), variant(4)],
    );
    const { calls, result } = yield* show(store, storefrontAnswers({ 2: 0, 3: 9 }, new Set([4])));
    expect(shown(result)).toEqual([['v1']]);
    expect(result.configured).toBe(true);
    expect(result.sections[0]?.cards[0]).toMatchObject({
      detailPath: '/produkt/sroub-1?variantDetail=v1',
      price: { grossMinor: 1210 },
    });
    expect(calls.filter((name) => name === 'application')).toHaveLength(1);
  }),
);

it.effect(
  'is configured only by an active section of the domain, also one not valid now, and asks no owner for any of them',
  () =>
    Effect.gen(function* configured() {
      const none = yield* show(storeOf([], []));
      expect([none.result.configured, none.result.sections, none.calls]).toEqual([false, [], []]);
      const elsewhere = yield* show(
        storeOf([section(1, manual(1), { domains: ['sroubshop-storefront'] })], [variant(1)]),
      );
      expect(elsewhere.result.configured).toBe(false);
      const inactive = yield* show(storeOf([section(1, manual(1), {}, false)], [variant(1)]));
      expect([inactive.result.configured, inactive.result.sections, inactive.calls]).toEqual([false, [], []]);
      const validity = { validUntil: '2026-12-29T12:00:00.000Z' };
      const ended = yield* show(storeOf([section(1, manual(1), { validity })], [variant(1)]));
      expect([ended.result.configured, ended.result.sections, ended.calls]).toEqual([true, [], []]);
    }),
);

it.effect('shows a section from its start until just before its end', () =>
  Effect.gen(function* schedule() {
    const validity = { validFrom: '2026-12-30T09:00:00.000Z', validUntil: '2026-12-30T17:00:00.000Z' };
    const store = storeOf([section(1, manual(1), { validity })], [variant(1)]);
    for (const [at, cards] of [
      ['2026-12-30T08:59:59.999Z', []],
      ['2026-12-30T09:00:00.000Z', [['v1']]],
      ['2026-12-30T16:59:59.999Z', [['v1']]],
      ['2026-12-30T17:00:00.000Z', []],
    ] as const) {
      const { result } = yield* show(store, storefrontAnswers(), {}, at);
      expect({ at, cards: shown(result) }).toEqual({ at, cards });
    }
  }),
);

it.effect('asks Availability for at most 30 variants and Assortment for at most 50 products at a time', () =>
  Effect.gen(function* batches() {
    const many = Array.from({ length: 130 }, (_, index) => variant(index + 1));
    const store = storeOf([section(1, manual(...many.map((_, index) => index + 1)), { maximumCards: 48 })], many);
    const { calls, result } = yield* show(store);
    expect(shown(result)[0]).toHaveLength(48);
    expect(
      Object.fromEntries(
        Map.groupBy(calls, (name) => name)
          .entries()
          .map(([name, all]) => [name, all.length]),
      ),
    ).toEqual({
      application: 1,
      products: 3,
      stock: 5,
      visibility: 3,
    });
    // An automatic section stops as soon as it is full, and after 120 refused candidates.
    const automatic = storeOf([section(1, newest)], many);
    expect((yield* show(automatic)).calls.filter((name) => name === 'stock')).toHaveLength(1);
    const soldOut = Object.fromEntries(many.map((_, index) => [index + 1, 0]));
    const empty = yield* show(automatic, storefrontAnswers(soldOut));
    expect([shown(empty.result), empty.calls.filter((name) => name === 'stock').length]).toEqual([[], 4]);
  }),
);

it.effect('shows no card while any owner does not answer, no purchasing context came, or the shop is not retail', () =>
  Effect.gen(function* outages() {
    const store = storeOf([section(1, manual(1))], [variant(1)]);
    for (const name of ['application', 'products', 'stock', 'visibility'] as const) {
      const { result } = yield* show(store, { ...storefrontAnswers(), [name]: silent });
      expect({ name, sections: result.sections }).toEqual({ name, sections: [] });
    }
    const wholesale = yield* show(store, {
      ...storefrontAnswers(),
      application: ({ requestedChannel, storefrontAppId }) =>
        Schema.decodeUnknownEffect(currentStorefrontApplicationOperation.response)({
          allowedChannels: ['B2B'],
          effectiveAt: NOON,
          outcome: 'CHANNEL_NOT_ALLOWED',
          ownerRevision: '1',
          reason: 'B2B only',
          requestedChannel,
          storefrontAppId,
          tenantId,
        }).pipe(Effect.orDie, Effect.map(ok)),
    });
    expect([wholesale.result.sections, wholesale.calls]).toEqual([[], ['application']]);
  }),
);

it.effect('asks for no stock without a purchasing context and refuses the sections of another storefront', () =>
  Effect.gen(function* refusals() {
    const store = storeOf([section(1, manual(1))], [variant(1)]);
    const input = yield* Schema.decodeEffect(ResolvedHomepageSectionsRequestSchema)(guest);
    const standIn = makeExecutionStandIn(resolvedHomepageSectionsCalls, {
      answers: storefrontAnswers(),
      operationAt: DateTime.makeUnsafe(NOON),
      services: () => ({ open: () => Effect.succeed(store) }),
    });
    const read = (trustedStorefrontId: string) =>
      atNoon(runResolvedHomepageSections(input, { ...standIn, scope: scope({ trustedStorefrontId }) }));
    expect((yield* read(SHOP)).result.sections).toEqual([]);
    expect(callsOf(standIn.steps)).toEqual(['application', 'visibility']);
    expect(Schema.is(ReadPermissionDenied)(yield* Effect.flip(read('sroubshop-storefront')))).toBe(true);
  }),
);

const priced = (index: number, grossMinor: number): HomepageVariant => ({
  ...variant(index),
  shopPrice: { currency: 'CZK', grossMinor, netMinor: grossMinor, unit: 'ks' },
});

it.effect(
  'S07 answers a signed-in customer or company exactly as a guest, filtered and sorted by the public price',
  () =>
    Effect.gen(function* signedIn() {
      const cheap: Settings['selection'] = {
        automatic: {
          filters: { priceRange: { currency: 'CZK', maximumGrossMinor: 1000 } },
          sort: { by: 'price-asc' },
        },
        mode: 'automatic',
      };
      const store = storeOf([section(1, cheap)], [priced(1, 900), priced(2, 2000), priced(3, 300)]);
      const signedInAnswer = yield* show(store, storefrontAnswers(), {
        customer: { customerAccountId: 'buyer', kind: 'account' },
      });
      expect(shown(signedInAnswer.result)).toEqual([['v3', 'v1']]);
      expect(signedInAnswer.result).toEqual((yield* show(store)).result);
    }),
);

const previewAnswers = (stock: Stock = {}): ExecutionStandInAnswers<typeof homepageSectionsPreviewCalls> => ({
  application,
  disclosure: (input) =>
    Schema.decodeUnknownEffect(publicationDisclosureOperation.response)({
      kind: 'products',
      observedAt: NOON,
      position: { generation: applicationId, tenantId },
      products: (input.kind === 'products' ? input.productIds : []).map((productId) => ({
        outcome: indexOf(productId) === 4 ? 'NOT_DISCLOSED' : 'DISCLOSED',
        productId,
      })),
    }).pipe(Effect.orDie, Effect.map(ok)),
  offer: ({ quantity, selection }) => {
    const answer = coverage(stock, selection.variantId, quantity.amount);
    return Schema.decodeUnknownEffect(publicationAvailabilityOperation.response)(
      indexOf(selection.variantId) === 5
        ? { observedAt: NOON, outcome: 'NOT_OFFERED', reason: 'NOT_ELIGIBLE' }
        : {
            available: { amount: answer.amount, unitRef: catalogRef('commerce.catalog.product-unit', unitId) },
            coverage: answer.coverage,
            observedAt: NOON,
            outcome: answer.coverage === 'COVERED' ? 'AVAILABLE' : 'UNAVAILABLE',
            reason: answer.coverage === 'COVERED' ? 'STOCK_COVERS_QUANTITY' : 'STOCK_INSUFFICIENT',
            requiredAmount: quantity.amount,
          },
    ).pipe(Effect.orDie, Effect.map(ok));
  },
  products,
});
const previewed = (answers: ExecutionStandInAnswers<typeof homepageSectionsPreviewCalls>) => {
  const catalogue = [variant(1), variant(2), variant(3, 10), variant(4), variant(5)];
  const standIn = makeExecutionStandIn(homepageSectionsPreviewCalls, {
    answers,
    operationAt: DateTime.makeUnsafe(NOON),
    services: () => ({ open: () => Effect.succeed(storeOf([section(1, manual(1, 2, 3, 4, 5))], catalogue)) }),
  });
  return Schema.decodeEffect(HomepageSectionsPreviewRequestSchema)({ context: guest }).pipe(
    Effect.flatMap((input) => runHomepageSectionsPreview(input, { ...standIn, scope: scope({}) })),
    Effect.map(({ result }) => {
      const [only] = result.sections;
      return { cards: ids(only?.cards ?? []), reasons: only?.omittedItems.map(({ omission }) => omission.reason) };
    }),
    atNoon,
  );
};

it.effect('tells staff why each manual variant of a shop has no card, without a purchasing context', () =>
  Effect.gen(function* reasons() {
    expect(yield* previewed(previewAnswers({ 2: 0, 3: 9 }))).toEqual({
      cards: ['v1'],
      reasons: ['sold-out', 'insufficient-stock', 'not-visible-on-domain', 'not-visible-on-domain'],
    });
    const unknown = Array.from({ length: 5 }, () => 'availability-unknown');
    const refused = ['availability-unknown', 'availability-unknown', 'availability-unknown', 'not-visible-on-domain'];
    for (const [answers, told] of [
      [{ application: silent }, unknown],
      [{ disclosure: silent }, unknown],
      [{ offer: silent }, [...refused, 'availability-unknown']],
      [{ products: silent }, [...refused, 'availability-unknown']],
    ] as const) {
      expect(yield* previewed({ ...previewAnswers(), ...answers })).toEqual({ cards: [], reasons: told });
    }
  }),
);
