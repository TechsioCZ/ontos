import { AddProductCategoryAssignmentPayloadSchema } from '../../verticals/catalog/shared/actions/add-product-category-assignment.ts';
import { deriveClassification } from '../../verticals/catalog/shared/domain/category-classification.ts';
import { ConfigurationUnitRefSchema } from '../../verticals/catalog/shared/resources/configuration-unit.ts';
import {
  CreateProductUnitPayloadSchema,
  CreateProductUnitResultSchema,
} from '../../verticals/catalog/shared/actions/create-product-unit.ts';
import { CreateVariantPayloadSchema } from '../../verticals/catalog/shared/actions/create-variant.ts';
import { DateTime, Effect, Predicate, Redacted, Result, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { SetProductUnitTargetDivisibilityPayloadSchema } from '../../verticals/catalog/shared/actions/set-product-unit-target-divisibility.ts';
import {
  classifyDiscoveryRetail,
  seedDiscoveryCatalog,
  seedDiscoveryCategories,
  seedDiscoveryDeniedProduct,
  seedDiscoveryLimitProducts,
  seedDiscoveryPackage,
  seedDiscoveryPrivateDefinition,
  seedDiscoveryInventoryProduct,
  seedDiscoveryRankingProducts,
  seedDiscoverySecondCatalog,
  discoveryPackageGtin,
} from '../integration/support/commerce-search-discovery-catalog.mts';
import {
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryLimitCorpus,
} from '../integration/support/commerce-search-discovery-expected.mts';
import { discoveryOwnerActionLayer } from '../integration/support/commerce-search-discovery-owner-facts.mts';

const axesAction = 'govern-variant-axes';
const controlledResource = 'controlled-attribute-value';
const createTypeAction = 'create-product-type';
const assignTypeAction = 'set-product-type';
const definitionAction = 'create-attribute-definition';
const createValueAction = 'create-controlled-attribute-value';
const updateAction = 'update-product';
const gtinAction = 'confirm-gtin';
const confirmAction = 'confirm-variant-combination';
const localizeAction = 'set-product-localized-facts';
const typeResource = 'product-type';
const unitResource = 'product-unit';
const definitionResource = 'attribute-definition';
const reason = 'D24 Guest Czech Mug discovery';
const evidenceRefs = ['fixture:guest-czech-mug:1'];
const unexpectedReceipt = 'unexpected owner receipt';
const createAction = 'create-product-category';
const createProductAction = 'create-product';
const assignSkuAction = 'assign-sku';
const authorityAction = 'govern-discovery-authority';
const decideAction = 'decide-product-type-unnecessary';
const productUnitAction = 'create-product-unit';
const assignUnit = 'set-product-unit-target-divisibility';
const tenantId = '11111111-1111-4111-8111-111111111111';
const compositionRevision = 'b'.repeat(64);
const ownerBaseUrl = (appId: string) => `https://fixture.invalid/${appId}-api`;
const {
  1: { intent },
} = discoveryExpectedFacts['guest-czech-mug'];
const ref = (type: string, resourceId: string, tenant = tenantId) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${type}`,
  tenantId: tenant,
});
const mug = (name: string, productId: string, variantId: string, tenant = tenantId) => {
  const productRef = ref('product', productId, tenant);
  const variantRef = ref('variant', variantId, tenant);
  const variant = { lifecycle: 'ACTIVE', productRef, variantId, variantRef };
  const product = {
    catalogReady: false,
    createdAt: '2026-12-01T10:00:00.000Z',
    lifecycle: 'DRAFT',
    name,
    productRef,
    revision: 1,
    updatedAt: '2026-12-01T10:00:00.000Z',
    variants: [{ ...variant, lifecycle: 'WORK_IN_PROGRESS' }],
  };
  return {
    active: { changed: true, product: { ...product, lifecycle: 'ACTIVE', revision: 2, variants: [variant] } },
    axes: { axisRevision: 1, changed: true, productRef },
    confirmed: {
      changed: true,
      combinationAxisRevision: 1,
      combinationKey: 'a'.repeat(64),
      variant,
      variantRevision: 2,
    },
    created: { classification: { kind: 'INDEPENDENT_PRODUCT' }, initialVariantRevision: 1, product, variantId },
    name,
    productRef,
    variantRef,
  };
};
const permitted = mug(
  intent.permittedTitle,
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
);
const permittedSources = Schema.decodeUnknownSync(SetProductUnitTargetDivisibilityPayloadSchema.fields.expectedSources)(
  {
    product: { resourceRef: permitted.productRef, revision: permitted.active.product.revision },
    variant: { resourceRef: permitted.variantRef, revision: permitted.confirmed.variantRevision },
  },
);
const hidden = mug(intent.hiddenTitle, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd');
const category = {
  category: {
    categoryRef: ref('product-category', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'),
    hidden: false,
    lifecycle: 'ACTIVE',
    name: 'Hrnky',
    position: 0,
    revision: 1,
  },
  changed: true,
  hierarchyRevision: 1,
};
const lookupGrantId = '22222222-2222-4222-8222-222222222222';
const changes = [
  lookupGrantId,
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
  '55555555-5555-4555-8555-555555555555',
].map((id) => ({ id, kind: 'FIELD_GRANT', revision: 1 }));

const partial = (at: number) => ({ at, reply: Response.json({ changes: changes.slice(1) }) });
const activation = (item: typeof permitted) =>
  [
    [axesAction, item.axes],
    [confirmAction, item.confirmed],
    [localizeAction, { changed: true, revision: 1 }],
    [localizeAction, { changed: true, revision: 1 }],
    [updateAction, item.active],
  ] as const;
const decision = { changed: true, decisionRevision: 1, decisionState: 'CONFIRMED', productRef: permitted.productRef };
const receipts = [
  [createAction, category],
  [createProductAction, permitted.created],
  [createProductAction, hidden.created],
  ...activation(permitted),
  ...activation(hidden),
  [decideAction, decision],
  [assignSkuAction, { revision: 1 }],
  ['rename-sku', { revision: 1 }],
  [authorityAction, { changes }],
] as const;

/** Drive the real authorized clients offline. Only the Fetch transport supplies scripted owner replies. */
interface Override {
  readonly at: number;
  readonly reply: Response;
}
type DynamicReceipt = (bodies: readonly Schema.Json[]) => Schema.Json;
const exerciseSeed = <A,>(
  run: (access: Parameters<typeof seedDiscoveryCatalog>[0]) => Effect.Effect<A, Error>,
  replies: readonly (readonly [string, Schema.Json | DynamicReceipt])[],
  override?: Override,
) => {
  const calls: { body: Schema.Json; headers: Headers; method: string; url: string }[] = [];
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const index = calls.length;
    const body = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(await request.text());
    calls.push({ body, headers: request.headers, method: request.method, url: request.url });
    if (override?.at === index) {
      return override.reply;
    }
    const receipt = replies[index];
    if (receipt && Predicate.isFunction(receipt[1])) {
      return Response.json(receipt[1](calls.map((call) => call.body)));
    }
    return receipt === undefined ? new Response(null, { status: 404 }) : Response.json(receipt[1]);
  };
  let signatures = 0;
  const seed = run({
    compositionRevision,
    ownerBaseUrl,
    signBuyer: (audience: string, legalEntity: boolean) =>
      Effect.sync(() => {
        signatures += 1;
        return Redacted.make(`Bearer ${audience}-${legalEntity ? 'seller' : 'tenant'}-${signatures}`);
      }),
    tenantId,
  }).pipe(Effect.provide(discoveryOwnerActionLayer), Effect.provideService(FetchHttpClient.Fetch, send));
  return { calls, seed };
};

const exercise = (override?: Override) => exerciseSeed(seedDiscoveryCatalog, receipts, override);

const variantGrants = (variantId: string, effectiveFrom: string, code: 'SKU' | 'GTIN' = 'SKU') => {
  const grant = (field: string, use: string) => ({
    decision: {
      effectiveFrom,
      revision: 1,
      state: 'GRANTED',
      target: {
        field,
        memberVariantId: variantId,
        resourceId: variantId,
        resourceType: permitted.variantRef.resourceType,
        scope: 'B2C_GUEST_DISCOVERY',
        tenantId,
      },
      use,
    },
    evidenceRefs,
    expectedRevision: 0,
    kind: 'FIELD_GRANT',
  });
  return {
    changes: [
      grant(code, 'LOOKUP'),
      grant(code, 'MATCH'),
      grant(code, 'DISPLAY'),
      grant('VARIANT_IDENTITY', 'DISPLAY'),
    ],
    reason,
  };
};

describe('Guest Czech mug Catalog setup', () => {
  const grantId = lookupGrantId;
  const revoked = { id: grantId, kind: 'FIELD_GRANT', revision: 2 };
  const restored = { ...revoked, revision: 3 };
  const lifecycle = [
    ...receipts,
    [authorityAction, { changes: [revoked] }],
    [authorityAction, { changes: [restored] }],
  ] as const;
  it.effect('revises only the permitted SKU LOOKUP once per committed transition', () =>
    Effect.gen(function* reviseSku() {
      const { calls, seed } = exerciseSeed(
        (access) =>
          Effect.gen(function* transitions() {
            const { revokeSkuLookup } = yield* seedDiscoveryCatalog(access);
            yield* TestClock.adjust('1 second');
            const from = DateTime.formatIso(yield* DateTime.now);
            const restore = yield* revokeSkuLookup;
            expect(yield* revokeSkuLookup).toBe(restore);
            yield* TestClock.adjust('1 second');
            const until = DateTime.formatIso(yield* DateTime.now);
            yield* restore;
            yield* restore;
            return [from, until] as const;
          }),
        lifecycle,
      );
      const times = yield* seed;
      expect(calls).toHaveLength(lifecycle.length);
      for (const [index, effectiveFrom] of times.entries()) {
        const call = calls[receipts.length + index];
        const [lookup] = variantGrants(permitted.variantRef.resourceId, effectiveFrom).changes;
        expect(call?.method).toBe('POST');
        expect(call?.url).toBe(`https://fixture.invalid/catalog-api/catalog/actions/${authorityAction}`);
        expect(call?.headers.get('authorization')).toBe(`Bearer catalog-tenant-${receipts.length + index + 1}`);
        expect(call?.body).toStrictEqual({
          changes: [
            {
              ...lookup,
              decision: {
                ...lookup?.decision,
                grantId,
                revision: index + 2,
                state: index === 0 ? 'REVOKED' : 'GRANTED',
              },
              expectedRevision: index + 1,
            },
          ],
          reason,
        });
      }
    }),
  );
  for (const [label, invalid, restoring] of [
    ['another grant', [{ ...revoked, id: tenantId }], false],
    ['another kind', [{ ...revoked, kind: 'LOCALIZED_LABEL' }], false],
    ['extra receipt', [revoked, restored], false],
    ['stale revocation', [restored], false],
    ['stale restoration', [revoked], true],
  ] as const) {
    it.effect(`refuses ${label} without retrying the write`, () =>
      Effect.gen(function* refuseRevision() {
        const at = receipts.length + Number(restoring);
        const { calls, seed } = exerciseSeed(
          (access) =>
            Effect.gen(function* refuse() {
              const { revokeSkuLookup } = yield* seedDiscoveryCatalog(access);
              const transition = restoring ? yield* revokeSkuLookup : Effect.asVoid(revokeSkuLookup);
              for (let attempt = 0; attempt < 2; attempt += 1) {
                const result = yield* Effect.result(transition);
                expect(Result.isFailure(result) && result.failure.message).toContain(unexpectedReceipt);
              }
            }),
          lifecycle,
          { at, reply: Response.json({ changes: invalid }) },
        );
        yield* seed;
        expect(calls).toHaveLength(at + 1);
      }),
    );
  }

  it.effect(
    'uses fresh tenant authorizations and activates both independently issued Products with Czech and English names',
    () =>
      Effect.gen(function* seedProducts() {
        const { calls, seed } = exercise();
        const seeded = yield* seed;
        expect(seeded.permittedSources).toStrictEqual(permittedSources);
        expect(seeded.catalog).toStrictEqual({
          hidden: hidden.productRef.resourceId,
          hiddenVariant: hidden.variantRef.resourceId,
          permitted: permitted.productRef.resourceId,
          permittedVariant: permitted.variantRef.resourceId,
        });
        expect(calls.map(({ method, url }) => [method, url])).toEqual(
          receipts.map(([action]) => ['POST', `https://fixture.invalid/catalog-api/catalog/actions/${action}`]),
        );
        for (const [index, { headers }] of calls.entries()) {
          expect(headers.get('authorization')).toBe(`Bearer catalog-tenant-${index + 1}`);
          expect(headers.get('x-ontos-composition-revision')).toBe(compositionRevision);
          expect(headers.has('x-action-intent')).toBe(false);
        }
        for (const name of ['idempotency-key', 'x-correlation-id']) {
          const values = new Set(calls.map(({ headers }) => headers.get(name)));
          expect(values.has(null)).toBe(false);
          expect(values.size).toBe(calls.length);
        }
        for (const [index, item] of [permitted, hidden].entries()) {
          expect(calls[index + 1]?.body).toStrictEqual({
            classification: { kind: 'INDEPENDENT_PRODUCT' },
            name: item.name,
            reason,
          });
          const start = 3 + index * 5;
          const { productRef, variantRef } = item;
          expect(calls[start]?.body).toMatchObject({
            axes: [],
            classification: { kind: 'AXIS_INITIALIZATION' },
            expectedAxisRevision: 0,
            productRef,
          });
          expect(calls[start + 1]?.body).toMatchObject({
            expectedAxisRevision: item.axes.axisRevision,
            expectedVariantRevision: item.created.initialVariantRevision,
            productRef,
            variantRef,
          });
          expect(calls[start + 2]?.body).toMatchObject({
            expectedRevision: 0,
            facts: { name: item.name },
            locale: 'cs-CZ',
            productRef,
          });
          expect(calls[start + 3]?.body).toStrictEqual({
            evidenceRefs,
            expectedRevision: 0,
            facts: { name: item === permitted ? discoveryEnglish.permittedTitle : discoveryEnglish.hiddenTitle },
            locale: 'en-US',
            productRef,
            reason,
          });
          expect(calls[start + 4]?.body).toMatchObject({ expectedRevision: 1, productRef, targetLifecycle: 'ACTIVE' });
        }
      }),
  );

  it.effect('confirms no type is needed against the permitted Product’s exact active inventory', () =>
    Effect.gen(function* confirmInventory() {
      const { calls, seed } = exercise();
      yield* seed;
      expect(calls[13]?.body).toStrictEqual({
        decisionState: 'CONFIRMED',
        evidenceRefs,
        expectedAxisRevision: permitted.axes.axisRevision,
        expectedDecisionRevision: 0,
        expectedProductRevision: permitted.active.product.revision,
        expectedValueRevisionTokens: [],
        expectedVariantRevisionTokens: [`${permitted.variantRef.resourceId}:${permitted.confirmed.variantRevision}`],
        productRef: permitted.productRef,
        reason,
        structuredAttributesRequired: false,
        variantAxesRequired: false,
      });
    }),
  );

  it.effect('renames the permitted Variant SKU before granting lookup, explanation and navigation', () =>
    Effect.gen(function* seedSku() {
      const { calls, seed } = exercise();
      const effectiveFrom = DateTime.formatIso(yield* DateTime.now);
      const { permittedVariant } = (yield* seed).catalog;
      const target = { kind: 'VARIANT', tenantId, variantId: permittedVariant };
      expect(calls.at(-3)?.body).toStrictEqual({
        code: 'LEGACY-CUP-7149',
        evidenceRefs,
        expectedRevision: 0,
        reason,
        target,
      });
      expect(calls.at(-2)?.body).toStrictEqual({
        code: 'NATIVE-MUG-CS-001',
        evidenceRefs,
        expectedRevision: 1,
        oldCode: 'LEGACY-CUP-7149',
        reason,
        target,
      });
      expect(calls.at(-1)?.body).toStrictEqual(variantGrants(permittedVariant, effectiveFrom));
    }),
  );

  for (const [label, at, body] of [
    [
      'another Tenant’s Product',
      1,
      mug(
        permitted.name,
        permitted.productRef.resourceId,
        permitted.variantRef.resourceId,
        '00000000-0000-4000-8000-000000000001',
      ).created,
    ],
    ['a duplicate Product', 2, mug(hidden.name, permitted.productRef.resourceId, hidden.variantRef.resourceId).created],
    ['a duplicate Variant', 2, mug(hidden.name, hidden.productRef.resourceId, permitted.variantRef.resourceId).created],
    [
      'an aliased Product and Variant',
      2,
      mug(hidden.name, hidden.productRef.resourceId, hidden.productRef.resourceId).created,
    ],
    ['an unbound initial Variant', 1, { ...permitted.created, variantId: hidden.variantRef.resourceId }],
    ['an unknown receipt field', 1, { ...permitted.created, extra: 'private' }],
    ['another Product’s axis revision', 3, hidden.axes],
    ['another Product’s confirmed Variant', 4, hidden.confirmed],
    ['a missing title change', 5, { changed: false, revision: 0 }],
    ['an unchanged English title', 6, { changed: false, revision: 1 }],
    ['a noninitial hidden English revision', 11, { changed: true, revision: 2 }],
    ['the wrong Product on activation', 7, hidden.active],
    ['an unchanged decision', 13, { ...decision, changed: false }],
    ['a revoked decision', 13, { ...decision, decisionState: 'REVOKED' }],
    ['a later decision', 13, { ...decision, decisionRevision: 2 }],
    ['a hidden Product decision', 13, { ...decision, productRef: hidden.productRef }],
    ['a noninitial SKU revision', 14, { revision: 2 }],
    ['a noninitial renamed SKU revision', 15, { revision: 2 }],
    [
      'an unexpected rename target',
      15,
      { revision: 1, target: { kind: 'VARIANT', tenantId, variantId: hidden.variantRef.resourceId } },
    ],
    ['a partial authority batch', 16, { changes: changes.slice(1) }],
    ['duplicate grants', 16, { changes: changes.map(() => changes[0]) }],
  ] as const) {
    it.effect(`stops at ${label}`, () =>
      Effect.gen(function* rejectReceipt() {
        const { calls, seed } = exercise({ at, reply: Response.json(body) });
        const failure = yield* Effect.flip(seed);
        expect(failure.message).toMatch(/unexpected owner receipt|distinct Catalog identities|invalid success body/u);
        expect(calls).toHaveLength(at + 1);
      }),
    );
  }

  it.effect('does not use a pending Product proposal as an owner-issued identity', () =>
    Effect.gen(function* rejectPending() {
      const { calls, seed } = exercise({ at: 1, reply: Response.json(permitted.created, { status: 202 }) });
      expect((yield* Effect.flip(seed)).message).toBe('Discovery fixture create-product: unexpected owner receipt');
      expect(calls).toHaveLength(2);
    }),
  );

  it.effect('does not expose a failed SKU assignment detail or attempt to grant uncommitted facts', () =>
    Effect.gen(function* rejectConflict() {
      const reply = Response.json(
        {
          _tag: 'AssignSkuActionConflictProblem',
          code: 'sku_action_conflict',
          detail: 'private action detail',
          status: 409,
          title: 'Conflict',
          type: 'about:blank',
        },
        { status: 409 },
      );
      const { calls, seed } = exercise({ at: 14, reply });
      expect((yield* Effect.flip(seed)).message).toBe(
        'Discovery fixture assign-sku: HTTP 409 (AssignSkuActionConflictProblem/sku_action_conflict)',
      );
      expect(calls).toHaveLength(15);
    }),
  );
});

const fixtureId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

describe('Denied discovery Product', () => {
  const name = 'Horní hrnek - soukromý';
  const deniedProductId = fixtureId(90);
  const deniedVariantId = fixtureId(91);
  const item = mug(name, deniedProductId, deniedVariantId);
  const replies = [[createProductAction, item.created], ...activation(item)] as const;

  it.effect('activates a bilingual mug without assigning a SKU or granting discovery rights', () =>
    Effect.gen(function* seedDenied() {
      const { calls, seed } = exerciseSeed(seedDiscoveryDeniedProduct, replies);
      expect(yield* seed).toStrictEqual({ deniedProductId, deniedVariantId });
      expect(calls.map(({ url }) => url.split('/').at(-1))).toStrictEqual(replies.map(([action]) => action));
      expect(calls[0]?.body).toStrictEqual({ classification: { kind: 'INDEPENDENT_PRODUCT' }, name, reason });
      const { productRef, variantRef } = item;
      expect(calls[1]?.body).toMatchObject({ axes: [], productRef });
      expect(calls[2]?.body).toMatchObject({ productRef, variantRef });
      expect(calls[3]?.body).toMatchObject({ facts: { name }, locale: 'cs-CZ', productRef });
      expect(calls[4]?.body).toMatchObject({ facts: { name: 'Highland mug - private' }, locale: 'en-US', productRef });
      expect(calls[5]?.body).toMatchObject({ productRef, targetLifecycle: 'ACTIVE' });
    }),
  );
  for (const [label, at, body] of [
    ['shared identity', 0, mug(name, deniedProductId, deniedProductId).created],
    ['invalid Product', 0, mug(name, 'invalid', deniedVariantId).created],
    ['invalid Variant', 0, mug(name, deniedProductId, 'invalid').created],
    ['unrelated activation', 5, permitted.active],
  ] as const) {
    it.effect(`rejects ${label}`, () =>
      Effect.gen(function* rejectDenied() {
        const { calls, seed } = exerciseSeed(seedDiscoveryDeniedProduct, replies, { at, reply: Response.json(body) });
        expect(yield* Effect.flip(seed)).toBeInstanceOf(Error);
        expect(calls).toHaveLength(at + 1);
      }),
    );
  }
});

describe('Second Tenant discovery Catalog', () => {
  const first = mug('Kameninová sada jantarová - hrnek', fixtureId(0), fixtureId(1));
  const second = mug('Kameninová sada měděná', fixtureId(2), fixtureId(3));
  const replies = [
    [createAction, category],
    [createProductAction, first.created],
    [createProductAction, second.created],
    ...activation(first),
    ...activation(second),
    [assignSkuAction, { revision: 1 }],
    [authorityAction, { changes }],
  ] as const;
  it.effect('publishes two bilingual Products and grants the shared SKU only to the first Variant', () =>
    Effect.gen(function* seedSecond() {
      const { calls, seed } = exerciseSeed(seedDiscoverySecondCatalog, replies);
      expect(yield* seed).toStrictEqual({
        productIds: [fixtureId(0), fixtureId(2)],
        variantIds: [fixtureId(1), fixtureId(3)],
      });
      expect(calls.map(({ url }) => url.split('/').at(-1))).toStrictEqual(replies.map(([action]) => action));
      expect(calls[0]?.body).toStrictEqual({ name: 'Hrnky', reason });
      for (const [index, item, english] of [
        [0, first, 'Stoneware set yellow amber mug'],
        [1, second, 'Stoneware set copper'],
      ] as const) {
        const { name, productRef, variantRef } = item;
        expect(calls[index + 1]?.body).toStrictEqual({ classification: { kind: 'INDEPENDENT_PRODUCT' }, name, reason });
        const start = 3 + index * 5;
        expect(calls[start]?.body).toMatchObject({ axes: [], productRef });
        expect(calls[start + 1]?.body).toMatchObject({ productRef, variantRef });
        for (const [offset, locale, title] of [
          [2, 'cs-CZ', name],
          [3, 'en-US', english],
        ] as const) {
          expect(calls[start + offset]?.body).toStrictEqual({
            evidenceRefs,
            expectedRevision: 0,
            facts: { name: title },
            locale,
            productRef,
            reason,
          });
        }
        expect(calls[start + 4]?.body).toStrictEqual({
          expectedRevision: 1,
          productRef,
          reason,
          targetLifecycle: 'ACTIVE',
        });
      }
      expect(calls.at(-2)?.body).toStrictEqual({
        code: 'NATIVE-MUG-CS-001',
        evidenceRefs,
        expectedRevision: 0,
        reason,
        target: { kind: 'VARIANT', tenantId, variantId: fixtureId(1) },
      });
      expect(calls.at(-1)?.body).toStrictEqual(variantGrants(fixtureId(1), DateTime.formatIso(yield* DateTime.now)));
    }),
  );
  it.effect('stops at malformed hierarchy, identity, activation and grant receipts', () =>
    Effect.gen(function* rejectSecondReceipts() {
      for (const [at, body] of [
        [0, { ...category, hierarchyRevision: 2 }],
        [2, mug(second.name, fixtureId(1), fixtureId(3)).created],
        [2, mug(second.name, fixtureId(2), fixtureId(1)).created],
        [2, mug(second.name, 'invalid', fixtureId(3)).created],
        [2, mug(second.name, fixtureId(2), 'invalid').created],
        [12, first.active],
        [13, { revision: 2 }],
        [14, { changes: changes.slice(1) }],
      ] as const) {
        const { calls, seed } = exerciseSeed(seedDiscoverySecondCatalog, replies, { at, reply: Response.json(body) });
        expect(yield* Effect.flip(seed)).toBeInstanceOf(Error);
        expect(calls).toHaveLength(at + 1);
      }
    }),
  );
});

describe('Guest Czech ranking', () => {
  const tiedTitle = 'Potah stolu bílý';
  const names = ['Potah stolu', tiedTitle, tiedTitle, 'Potah na stůl', 'Potah desky', 'Potah stoku'];
  const products = names.map((name, index) => mug(name, fixtureId(index * 2), fixtureId(index * 2 + 1)));
  const replies = [
    ...products.map(({ created }) => [createProductAction, created] as const),
    ...products.flatMap(activation),
    [assignSkuAction, { revision: 1 }],
    [authorityAction, { changes }],
  ] as const;

  it.effect('publishes identical Czech titles under distinct owner Product IDs', () =>
    Effect.gen(function* seedRanking() {
      const { calls, seed } = exerciseSeed(seedDiscoveryRankingProducts, replies);
      const { knownVariantId, rankingProductIds } = yield* seed;
      expect(rankingProductIds).toStrictEqual(products.map(({ productRef }) => productRef.resourceId));
      expect(Object.isFrozen(rankingProductIds)).toBe(true);
      expect(knownVariantId).toBe(fixtureId(1));
      expect(calls.at(-2)?.body).toStrictEqual({
        code: 'QUARTZ-OLD-804',
        evidenceRefs,
        expectedRevision: 0,
        reason,
        target: { kind: 'VARIANT', tenantId, variantId: fixtureId(1) },
      });
      expect(calls.at(-1)?.body).toStrictEqual(variantGrants(fixtureId(1), DateTime.formatIso(yield* DateTime.now)));
      expect(calls.map(({ url }) => url.split('/').at(-1))).toEqual(replies.map(([action]) => action));
      for (const [index, { productRef }] of products.entries()) {
        const start = products.length + index * 5;
        expect(calls[start]?.body).toMatchObject({ axes: [], productRef });
        for (const [offset, locale, name] of [
          [2, 'cs-CZ', names[index]],
          [3, 'en-US', `Table cover ${index + 1}`],
        ] as const) {
          expect(calls[start + offset]?.body).toStrictEqual({
            evidenceRefs,
            expectedRevision: 0,
            facts: locale === 'cs-CZ' ? { description: 'Zinkovník', name } : { name },
            locale,
            productRef,
            reason,
          });
        }
      }
    }),
  );

  const grantId = lookupGrantId;
  const revoke = (id: string) =>
    exerciseSeed(
      (access) =>
        Effect.gen(function* revokeKnown() {
          const { revokeKnownLookup } = yield* seedDiscoveryRankingProducts(access);
          yield* TestClock.adjust('1 second');
          expect(yield* revokeKnownLookup).toBeUndefined();
          yield* revokeKnownLookup;
        }),
      [...replies, [authorityAction, { changes: [{ id, kind: 'FIELD_GRANT', revision: 2 }] }]],
    );
  it.effect('revokes only the known LOOKUP once, without restoration', () =>
    Effect.gen(function* checkRevocation() {
      const { calls, seed } = revoke(grantId);
      yield* seed;
      expect(calls).toHaveLength(replies.length + 1);
      const [lookup] = variantGrants(fixtureId(1), DateTime.formatIso(yield* DateTime.now)).changes;
      expect(calls.at(-1)?.body).toStrictEqual({
        changes: [
          { ...lookup, decision: { ...lookup?.decision, grantId, revision: 2, state: 'REVOKED' }, expectedRevision: 1 },
        ],
        reason,
      });
    }),
  );
  it.effect('rejects a revocation receipt for another grant', () =>
    Effect.gen(function* wrongGrant() {
      expect((yield* Effect.flip(revoke(fixtureId(99)).seed)).message).toContain(unexpectedReceipt);
    }),
  );
  const teapot = mug('Čajník z litiny', fixtureId(12), fixtureId(13));
  const inventoryReplies = [
    [createProductAction, teapot.created],
    ...activation(teapot),
    [assignSkuAction, { revision: 1 }],
    [authorityAction, { changes }],
  ] as const;
  it.effect('activates and discloses a separate teapot only during inventory seeding', () =>
    Effect.gen(function* inventory() {
      const { calls, seed } = exerciseSeed(seedDiscoveryInventoryProduct, inventoryReplies);
      expect(yield* seed).toStrictEqual({ productId: fixtureId(12), variantId: fixtureId(13) });
      expect(calls.map(({ url }) => url.split('/').at(-1))).toEqual(inventoryReplies.map(([action]) => action));
      expect(calls[3]?.body).toMatchObject({ facts: { name: 'Čajník z litiny' }, locale: 'cs-CZ' });
      expect(calls[4]?.body).toMatchObject({ facts: { name: 'Porcelain teapot' }, locale: 'en-US' });
      expect(calls[6]?.body).toStrictEqual({
        code: 'QUARTZ-NEW-962',
        evidenceRefs,
        expectedRevision: 0,
        reason,
        target: { kind: 'VARIANT', tenantId, variantId: fixtureId(13) },
      });
      expect(calls[7]?.body).toStrictEqual(variantGrants(fixtureId(13), DateTime.formatIso(yield* DateTime.now)));
    }),
  );
  it.effect('requires complete grants for both inventory SKUs', () =>
    Effect.gen(function* partialGrants() {
      expect(
        (yield* Effect.flip(exerciseSeed(seedDiscoveryRankingProducts, replies, partial(replies.length - 1)).seed))
          .message,
      ).toContain(unexpectedReceipt);
      expect(
        (yield* Effect.flip(
          exerciseSeed(seedDiscoveryInventoryProduct, inventoryReplies, partial(inventoryReplies.length - 1)).seed,
        )).message,
      ).toContain(unexpectedReceipt);
    }),
  );

  it.effect('rejects a reused owner identity for the second identical title before activation', () =>
    Effect.gen(function* rejectDuplicateTitleIdentity() {
      const { calls, seed } = exerciseSeed(seedDiscoveryRankingProducts, replies, {
        at: 2,
        reply: Response.json(mug(tiedTitle, fixtureId(2), fixtureId(5)).created),
      });
      expect((yield* Effect.flip(seed)).message).toContain('distinct Catalog identities');
      expect(calls).toHaveLength(3);
    }),
  );
});

const expectedLimitFacts = (name: string, index: number) => {
  if (index === 5) {
    return { name };
  }
  const description =
    index === 3 ? 'GLAZE-RED-671 5901234123457 stěna židle lampa dětský stůl televizorů Yellow Zinkovník' : 'Zinkovník';
  return { description, name };
};

describe('Guest Czech result limit', () => {
  const products = discoveryLimitCorpus.products.map((name, index) =>
    mug(name, fixtureId(index * 2), fixtureId(index * 2 + 1)),
  );
  const attributeDefinitionRef = {
    moduleId: 'commerce.catalog',
    resourceId: fixtureId(80),
    resourceType: 'commerce.catalog.attribute-definition',
    tenantId,
  } as const;
  const productTypeRef = ref(typeResource, fixtureId(81));
  const productRef = ref('product', fixtureId(0));
  const assigned = { currentProductTypeRef: productTypeRef, productRef, revision: 2, unresolvedProductRefs: [] };
  const applicability = { attributeDefinitionRef, productLevel: true, productRef, revision: 1, variantLevel: false };
  const values = { attributeValueSetId: fixtureId(82), revision: 1, state: 'SET' };
  const seedLimits = (access: Parameters<typeof seedDiscoveryCatalog>[0]) =>
    seedDiscoveryLimitProducts(access, attributeDefinitionRef, '0');
  const last = mug(discoveryLimitCorpus.products[5], fixtureId(10), fixtureId(11));
  const glaze = ref(definitionResource, fixtureId(90));
  const glazeType = ref(typeResource, fixtureId(91));
  const red = ref(controlledResource, fixtureId(92));
  const blue = ref(controlledResource, fixtureId(93));
  const size = ref(definitionResource, fixtureId(96));
  const small = ref(controlledResource, fixtureId(97));
  const large = ref(controlledResource, fixtureId(98));
  const capacity = ref(definitionResource, fixtureId(102));
  const definitions = [glaze, size, capacity];
  const expectedValues = (definition: typeof capacity) =>
    definition === capacity
      ? [250, 350].map((amount) => ({ amount, kind: 'MEASUREMENT', unit: 'ml' }))
      : (definition === glaze ? [red, blue] : [small, large]).map((valueRef) => ({ kind: 'CONTROLLED', valueRef }));
  const unitAction = 'create-configuration-unit';
  const unitRequest = Schema.decodeUnknownSync(Schema.Struct({ unitRef: ConfigurationUnitRefSchema }));
  const echoUnit: DynamicReceipt = (bodies) => ({ revision: 1, unit: unitRequest(bodies.at(-1)).unitRef });
  const binding = { id: fixtureId(107), kind: 'MEASUREMENT_UNIT_BINDING', revision: 1 };
  const axisChanges = [
    ...changes,
    ...[99, 105, 106, 110, 111, 112].map((id) => ({ id: fixtureId(id), kind: 'FIELD_GRANT', revision: 1 })),
    binding,
  ];
  const pieceUnitAt = products.length;
  const productUnitRequest = Schema.decodeUnknownSync(CreateProductUnitPayloadSchema);
  const divisibilityRequest = Schema.decodeUnknownSync(SetProductUnitTargetDivisibilityPayloadSchema);
  const pieceRule = { revision: 1, rounding: 'UP', step: '1' } as const;
  const foreignPieceUnit = ref(unitResource, fixtureId(109));
  type UnitRef = typeof foreignPieceUnit;
  const purchaseUnit =
    (
      fault: {
        readonly assigned?: true;
        readonly rule?: number;
        readonly ruleUnit?: UnitRef;
        readonly unit?: UnitRef;
      } = {},
    ): DynamicReceipt =>
    (bodies) => {
      const unit = fault.unit ?? productUnitRequest(bodies[pieceUnitAt]).unitRef;
      const ruleRevision = { ...pieceRule, revision: fault.rule ?? 1, unit: fault.ruleUnit ?? unit };
      if (fault.assigned === undefined) {
        return { ruleRevision, unit };
      }
      const { variantRef } = products[0] ?? permitted;
      const targetDivisibility = {
        divisible: false,
        revision: 1,
        targetId: variantRef.resourceId,
        targetType: variantRef.resourceType,
        tenantId,
        unit,
      };
      return { ruleRevision, targetDivisibility, unit };
    };
  const echoPieceUnit = purchaseUnit();
  const divisibility =
    (
      fault: {
        readonly changed?: false;
        readonly divisible?: true;
        readonly revision?: number;
        readonly rule?: number;
        readonly targetId?: string;
      } = {},
    ): DynamicReceipt =>
    (bodies) => {
      const { target } = divisibilityRequest(bodies.at(-1));
      return {
        changed: fault.changed ?? true,
        ruleRevision: { ...pieceRule, revision: fault.rule ?? 1, unit: target.unit },
        targetDivisibility: {
          ...target,
          divisible: fault.divisible ?? false,
          revision: fault.revision ?? 1,
          targetId: fault.targetId ?? target.targetId,
        },
        unit: target.unit,
      };
    };
  const echoDivisibility = divisibility();
  const untyped = (item: (typeof products)[number]) =>
    [
      ...activation(item),
      [decideAction, { ...decision, productRef: item.productRef }],
      [assignUnit, echoDivisibility],
    ] as const;
  const beforeVariant = [
    ...products.map(({ created }) => [createProductAction, created] as const),
    [productUnitAction, echoPieceUnit] as const,
    [createTypeAction, { productTypeRef, revision: 1 }] as const,
    [assignTypeAction, assigned] as const,
    ['govern-product-attribute-applicability', applicability] as const,
    ['set-product-attribute-values', values] as const,
    ...products
      .slice(0, 1)
      .flatMap((item) =>
        activation({ ...item, active: { changed: true, product: { ...item.active.product, revision: 3 } } }),
      ),
    [assignUnit, echoDivisibility] as const,
    [assignSkuAction, { revision: 1 }] as const,
    ...products.slice(1, 2).flatMap(untyped),
    [assignSkuAction, { revision: 1 }] as const,
    [authorityAction, { changes }] as const,
    ...products.slice(2, 5).flatMap(untyped),
    [gtinAction, { revision: 1 }] as const,
    [authorityAction, { changes }] as const,
    ...([
      [definitionAction, { attributeDefinitionRef: glaze, revision: 1 }],
      [createValueAction, { controlledValueRef: red, revision: 1 }],
      [createValueAction, { controlledValueRef: blue, revision: 1 }],
      [definitionAction, { attributeDefinitionRef: size, revision: 1 }],
      [createValueAction, { controlledValueRef: small, revision: 1 }],
      [createValueAction, { controlledValueRef: large, revision: 1 }],
      [unitAction, echoUnit],
      [unitAction, echoUnit],
      [definitionAction, { attributeDefinitionRef: capacity, revision: 1 }],
      [createTypeAction, { productTypeRef: glazeType, revision: 1 }],
      [assignTypeAction, { ...assigned, currentProductTypeRef: glazeType, productRef: last.productRef }],
    ] as const),
  ];
  const variantAt = beforeVariant.length;
  const proposal = (bodies: readonly Schema.Json[]): typeof CreateVariantPayloadSchema.Type =>
    Schema.decodeUnknownSync(CreateVariantPayloadSchema)(bodies[variantAt]);
  const blueMember = (bodies: readonly Schema.Json[]) => {
    const { variantRef } = proposal(bodies);
    return { ...last.confirmed.variant, variantId: variantRef.resourceId, variantRef };
  };
  const replies = [
    ...beforeVariant,
    ...([
      [
        'create-variant',
        (bodies: readonly Schema.Json[]) => ({
          classification: proposal(bodies).classification,
          variant: { ...blueMember(bodies), lifecycle: 'WORK_IN_PROGRESS' },
        }),
      ],
      ...definitions.map(
        (definition) =>
          [
            'govern-product-attribute-applicability',
            {
              attributeDefinitionRef: definition,
              productLevel: false,
              productRef: last.productRef,
              revision: 1,
              variantLevel: true,
            },
          ] as const,
      ),
      ...[94, 100, 103, 95, 101, 104].map(
        (id) => ['set-variant-attribute-override', { ...values, attributeValueSetId: fixtureId(id) }] as const,
      ),
      [axesAction, last.axes],
      ...definitions.map(
        () =>
          [
            'govern-variant-allowed-values',
            { allowanceRevision: 1, changed: true, productRef: last.productRef },
          ] as const,
      ),
      [confirmAction, last.confirmed],
      [
        confirmAction,
        (bodies: readonly Schema.Json[]) => ({
          ...last.confirmed,
          combinationKey: 'b'.repeat(64),
          variant: blueMember(bodies),
        }),
      ],
      [localizeAction, { changed: true, revision: 1 }],
      [localizeAction, { changed: true, revision: 1 }],
      [
        updateAction,
        (bodies: readonly Schema.Json[]) => ({
          changed: true,
          product: { ...last.active.product, revision: 3, variants: [blueMember(bodies), last.confirmed.variant] },
        }),
      ],
      [assignUnit, echoDivisibility],
      [assignUnit, echoDivisibility],
      [assignSkuAction, { revision: 1 }],
      [authorityAction, { changes }],
      [authorityAction, { changes: axisChanges }],
    ] as const),
  ];
  const actionsAt = (name: string): readonly number[] =>
    replies.flatMap(([action], at) => (action === name ? [at] : []));
  const divisibilityAts = actionsAt(assignUnit);
  const decisionAts = actionsAt(decideAction);
  const lastAction = (name: string): number => replies.findLastIndex(([action]) => action === name);
  const capacityAt = lastAction(definitionAction);
  const unitAt = lastAction(unitAction) - 1;
  const sizeAt = unitAt - 3;
  const authorityAt = lastAction(authorityAction);
  const axesAt = lastAction(axesAction);
  const overrideAt = replies.findIndex(([action]) => action === 'set-variant-attribute-override');
  const blueAt = lastAction(confirmAction);

  /** Every limit Variant gets the one indivisible purchase Unit; untyped limit Products get the confirmed decision. */
  const expectPurchaseAcceptance = (
    bodies: readonly Schema.Json[],
    variantRef: ReturnType<typeof proposal>['variantRef'],
    pieceUnitRef: (typeof CreateProductUnitPayloadSchema.Type)['unitRef'],
  ) => {
    expect(bodies[pieceUnitAt]).toStrictEqual({
      code: 'D24-PCS',
      evidenceRefs,
      label: 'Kus',
      reason,
      rule: { rounding: 'UP', step: '1' },
      unitRef: ref(unitResource, pieceUnitRef.resourceId),
    });
    const limitMembers = [
      ...products.slice(0, 5).map((item, index) => ({
        productRef: item.productRef,
        productRevision: index === 0 ? 3 : 2,
        variantRef: item.variantRef,
      })),
      ...[last.variantRef, variantRef].map((member) => ({
        productRef: last.productRef,
        productRevision: 3,
        variantRef: member,
      })),
    ];
    expect(divisibilityAts).toHaveLength(limitMembers.length);
    for (const [index, member] of limitMembers.entries()) {
      expect(bodies[divisibilityAts[index] ?? -1]).toStrictEqual({
        divisible: false,
        evidenceRefs,
        expectedSources: {
          product: { resourceRef: member.productRef, revision: member.productRevision },
          variant: { resourceRef: member.variantRef, revision: 2 },
        },
        reason,
        target: {
          targetId: member.variantRef.resourceId,
          targetType: member.variantRef.resourceType,
          tenantId,
          unit: pieceUnitRef,
        },
      });
    }
    expect(decisionAts).toHaveLength(4);
    for (const [index, item] of products.slice(1, 5).entries()) {
      const decisionAt = decisionAts[index] ?? -1;
      expect(replies[decisionAt + 1]?.[0]).toBe(assignUnit);
      expect(bodies[decisionAt]).toStrictEqual({
        decisionState: 'CONFIRMED',
        evidenceRefs,
        expectedAxisRevision: item.axes.axisRevision,
        expectedDecisionRevision: 0,
        expectedProductRevision: item.active.product.revision,
        expectedValueRevisionTokens: [],
        expectedVariantRevisionTokens: [`${item.variantRef.resourceId}:${item.confirmed.variantRevision}`],
        productRef: item.productRef,
        reason,
        structuredAttributesRequired: false,
        variantAxesRequired: false,
      });
    }
  };

  it.effect('provides direct Pricing classification for every limit Product, including the shared axis Product', () =>
    Effect.gen(function* retailClassification() {
      const { pricingCategory } = yield* exercise().seed;
      const { limitProductIds } = yield* exerciseSeed(seedLimits, replies).seed;
      const rows: { categoryId: string; productId: string; tenantId: string }[] = [];
      const persist: DynamicReceipt = (bodies) => {
        const { categoryRef, productRef: candidate } = Schema.decodeUnknownSync(
          AddProductCategoryAssignmentPayloadSchema,
        )(bodies.at(-1));
        rows.push({
          categoryId: categoryRef.resourceId,
          productId: candidate.resourceId,
          tenantId: candidate.tenantId,
        });
        return { assignmentRevision: rows.length + 2, categoryRef, changed: true, productRef: candidate };
      };
      yield* exerciseSeed(
        (access) => classifyDiscoveryRetail(access, pricingCategory, limitProductIds),
        limitProductIds.map(() => ['add-product-category-assignment', persist] as const),
      ).seed;
      for (const productId of limitProductIds) {
        const candidate = { resourceId: productId, tenantId };
        const assignments = rows
          .filter((row) => row.tenantId === tenantId && row.productId === productId)
          .map((row) => ({ categoryRef: { resourceId: row.categoryId, tenantId }, productRef: candidate }));
        expect(
          deriveClassification(candidate, assignments, [{ categoryRef: pricingCategory, lifecycle: 'ACTIVE' }], {
            assignments: rows.length + 2,
            hierarchy: 8,
          }),
        ).toMatchObject({
          directCategories: [{ resourceId: pricingCategory.resourceId, tenantId }],
          status: 'AVAILABLE',
        });
      }
    }),
  );

  it.effect('keeps the private and dual controls and grants only red a SKU on the sixth Product', () =>
    Effect.gen(function* seedLimit() {
      const { calls, seed } = exerciseSeed(seedLimits, replies);
      expect(products).toHaveLength(6);
      const dualVariantId = fixtureId(3);
      const gtinVariantId = fixtureId(9);
      expect(products[1]?.name).toBe('Kameninová sada modrá');
      const result = yield* seed;
      const bodies = calls.map((call) => call.body);
      const { variantRef } = proposal(bodies);
      const { unitRef } = unitRequest(bodies[unitAt]);
      const { unitRef: foreignUnitRef } = unitRequest(bodies[unitAt + 1]);
      const { unitRef: pieceUnitRef } = productUnitRequest(bodies[pieceUnitAt]);
      const identities = [
        ...definitions,
        red,
        blue,
        small,
        large,
        glazeType,
        last.productRef,
        last.variantRef,
        variantRef,
        unitRef,
        foreignUnitRef,
        pieceUnitRef,
      ];
      expect(new Set(identities.map((item) => item.resourceId)).size).toBe(identities.length);
      expectPurchaseAcceptance(bodies, variantRef, pieceUnitRef);
      expect(result).toStrictEqual({
        axis: {
          attributeId: glaze.resourceId,
          blueId: blue.resourceId,
          blueVariantId: variantRef.resourceId,
          capacityAttributeId: capacity.resourceId,
          foreignUnitId: foreignUnitRef.resourceId,
          largeId: large.resourceId,
          productId: last.productRef.resourceId,
          redId: red.resourceId,
          redVariantId: last.variantRef.resourceId,
          sizeAttributeId: size.resourceId,
          smallId: small.resourceId,
          unitId: unitRef.resourceId,
        },
        dualVariantId,
        gtinVariantId,
        limitProductIds: products.map((item) => item.productRef.resourceId),
        pieceUnit: { ruleRevision: { ...pieceRule, unit: pieceUnitRef }, unit: pieceUnitRef },
        unpricedVariantId: products[0]?.variantRef.resourceId,
      });
      expect(calls[25]?.body).toStrictEqual({
        code: 'MODRÁ',
        evidenceRefs,
        expectedRevision: 0,
        reason,
        target: { kind: 'VARIANT', tenantId, variantId: dualVariantId },
      });
      expect(calls[26]?.body).toStrictEqual(variantGrants(dualVariantId, DateTime.formatIso(yield* DateTime.now)));
      expect(calls.map(({ url }) => url.split('/').at(-1))).toEqual(replies.map(([action]) => action));
      const effectiveAt = DateTime.formatIso(yield* DateTime.now);
      expect(bodies[48]).toStrictEqual({
        attributionEvidenceRef: 'fixture:guest-czech-mug:1',
        code: '5901234123457',
        effectiveAt,
        expectedRevision: 0,
        reason,
        target: { kind: 'VARIANT', tenantId, variantId: gtinVariantId },
      });
      expect(bodies[49]).toStrictEqual(variantGrants(gtinVariantId, effectiveAt, 'GTIN'));
      expect(bodies[sizeAt - 3]).toMatchObject({
        controlledValueKind: 'COLOR',
        levels: ['VARIANT'],
        valueKind: 'CONTROLLED',
      });
      expect(bodies[sizeAt]).toMatchObject({
        controlledValueKind: 'SIZE',
        label: 'Velikost',
        levels: ['VARIANT'],
        multiplicity: 'SINGLE',
        valueKind: 'CONTROLLED',
      });
      for (const [index, label] of ['Malá', 'Velká'].entries()) {
        const body = bodies[sizeAt + 1 + index];
        expect(body).toMatchObject({ attributeDefinitionRef: size, label, specialization: 'SIZE' });
        expect(body).not.toHaveProperty('color');
      }
      for (const [index, code, dimension, unit] of [
        [0, 'ml', 'volume', unitRef],
        [1, 'g', 'mass', foreignUnitRef],
      ] as const) {
        expect(bodies[unitAt + index]).toMatchObject({
          code,
          dimension,
          effectiveFrom: effectiveAt,
          evidenceRefs,
          reason,
          unitRef: ref('unit', unit.resourceId),
        });
      }
      expect(bodies[capacityAt]).toMatchObject({
        label: 'Capacity',
        levels: ['VARIANT'],
        measurement: { canonicalUnit: 'ml', decimalPlaces: 0, quantity: 'volume' },
        multiplicity: 'SINGLE',
        specialStates: [],
        valueKind: 'MEASUREMENT',
      });
      expect(bodies[lastAction(createTypeAction)]).toMatchObject({
        rules: definitions.map((definition) => ({
          attributeDefinitionRef: definition,
          level: 'VARIANT',
          required: true,
        })),
      });
      expect(bodies[lastAction(assignTypeAction)]).toMatchObject({
        expectedProductRevision: 1,
        impactBasis: `cart:v2:${tenantId}:0:a117288688ad59388f308b82aa30755bcd67d6461625521d70a42c11912dcc05`,
        nextProductTypeRef: glazeType,
        productRef: last.productRef,
      });
      expect(bodies[variantAt]).toMatchObject({
        classification: { kind: 'NEW_REALIZATION', newVariantRef: variantRef },
        expectedProductRevision: 2,
        productRef: last.productRef,
      });
      expect(bodies[axesAt]).toMatchObject({
        axes: definitions.map((definition) => ({
          attributeDefinitionRef: definition,
          definitionRevision: 1,
          expectedAllowanceRevision: 0,
        })),
        classification: { kind: 'AXIS_ADDITION' },
        expectedAxisRevision: 0,
      });
      for (const [axis, definition] of definitions.entries()) {
        expect(bodies[variantAt + 1 + axis]).toMatchObject({
          attributeDefinitionRef: definition,
          productLevel: false,
          productRef: last.productRef,
          variantLevel: true,
        });
        const axisValues = expectedValues(definition);
        expect(bodies[axesAt + 1 + axis]).toMatchObject({
          attributeDefinitionRef: definition,
          expectedAxisRevision: 1,
          values: axisValues,
        });
        for (const [index, member] of [last.variantRef, variantRef].entries()) {
          expect(bodies[overrideAt + index * definitions.length + axis]).toMatchObject({
            attributeDefinitionRef: definition,
            values: [axisValues[index]],
            variantRef: member,
          });
        }
      }
      for (const [index, member] of [last.variantRef, variantRef].entries()) {
        expect(bodies[blueAt - 1 + index]).toMatchObject({
          expectedAxisRevision: 1,
          expectedVariantRevision: 1,
          variantRef: member,
        });
      }
      expect(bodies[lastAction(assignSkuAction)]).toMatchObject({
        code: 'GLAZE-RED-671',
        target: { variantId: last.variantRef.resourceId },
      });
      expect(bodies.at(-2)).toStrictEqual(
        variantGrants(last.variantRef.resourceId, DateTime.formatIso(yield* DateTime.now)),
      );
      const facet = (resourceId: string, attributeDefinitionId: string) => ({
        decision: {
          effectiveFrom: effectiveAt,
          revision: 1,
          state: 'GRANTED',
          target: {
            attributeDefinitionId,
            field: 'VARIANT_AXIS_VALUE',
            memberVariantId: resourceId,
            resourceId,
            resourceType: last.variantRef.resourceType,
            scope: 'B2C_GUEST_DISCOVERY',
            tenantId,
          },
          use: 'FACET',
        },
        evidenceRefs,
        expectedRevision: 0,
        kind: 'FIELD_GRANT',
      });
      expect(bodies.at(-1)).toStrictEqual({
        changes: [
          variantGrants(variantRef.resourceId, effectiveAt).changes[3],
          ...definitions.flatMap(({ resourceId }) => [
            facet(last.variantRef.resourceId, resourceId),
            facet(variantRef.resourceId, resourceId),
          ]),
          ...[0, 2, 3].map((index) => variantGrants(fixtureId(index * 2 + 1), effectiveAt).changes[3]),
          {
            decision: {
              definitionRef: capacity,
              expectedRevision: 0,
              unit: { revision: 1, unitRef },
              unitSymbol: 'ml',
            },
            kind: binding.kind,
          },
        ],
        reason,
      });
      const basis = { attributeDefinitionRef, evidenceRefs, expectedRevision: null, productRef, reason };
      expect(calls.slice(7, 11).map(({ body }) => body)).toStrictEqual([
        { name: 'Hrnky s obkladem', reason, rules: [{ attributeDefinitionRef, level: 'PRODUCT', required: false }] },
        {
          expectedProductRevision: 1,
          impactBasis: `cart:v2:${tenantId}:0:a117288688ad59388f308b82aa30755bcd67d6461625521d70a42c11912dcc05`,
          nextProductTypeRef: productTypeRef,
          productRef,
          reason,
        },
        { ...basis, productLevel: true, variantLevel: false },
        {
          ...basis,
          classification: { evidenceRefs, kind: 'EVIDENCED_CORRECTION', reason },
          values: [{ kind: 'TEXT', text: 'Privátníobklad' }],
        },
      ]);
      expect(calls[17]?.body).toStrictEqual({
        code: 'ARCHIVEX92741',
        evidenceRefs,
        expectedRevision: 0,
        reason,
        target: { kind: 'VARIANT', tenantId, variantId: fixtureId(1) },
      });
      expect(calls[17]?.headers.get('authorization')).toBe('Bearer catalog-tenant-18');
      const updates = replies.flatMap(([action], at) => (action === updateAction ? [at] : []));
      expect(updates).toHaveLength(products.length);
      for (const [index, { name, productRef: currentRef }] of products.entries()) {
        expect(calls[index]?.body).toMatchObject({ classification: { kind: 'INDEPENDENT_PRODUCT' }, name });
        const updateAt = updates[index];
        if (updateAt === undefined) {
          throw new Error(`Missing activation for ${name}`);
        }
        expect(calls[updateAt - 2]?.body).toStrictEqual({
          evidenceRefs,
          expectedRevision: 0,
          facts: expectedLimitFacts(name, index),
          locale: 'cs-CZ',
          productRef: currentRef,
          reason,
        });
        expect(calls[updateAt - 1]?.body).toStrictEqual({
          evidenceRefs,
          expectedRevision: 0,
          facts: { name: discoveryEnglish.products[index] },
          locale: 'en-US',
          productRef: currentRef,
          reason,
        });
        expect(calls[updateAt]?.body).toMatchObject({
          expectedRevision: index === 0 || index === 5 ? 2 : 1,
          productRef: currentRef,
          targetLifecycle: 'ACTIVE',
        });
      }
    }),
  );

  for (const [label, at, receipt] of [
    ['missing Unit', unitAt, () => ({ revision: 1 })],
    [
      'repeated Unit',
      unitAt + 1,
      (bodies: readonly Schema.Json[]) => ({ revision: 1, unit: unitRequest(bodies[unitAt]).unitRef }),
    ],
    [
      'later Unit revision',
      unitAt,
      (bodies: readonly Schema.Json[]) => ({ revision: 2, unit: unitRequest(bodies[unitAt]).unitRef }),
    ],
  ] as const) {
    it.effect(`rejects ${label}`, () =>
      Effect.gen(function* rejectUnit() {
        const { calls, seed } = exerciseSeed(seedLimits, [...replies.slice(0, at), [unitAction, receipt]]);
        expect((yield* Effect.flip(seed)).message).toContain(unitAction);
        expect(calls).toHaveLength(at + 1);
      }),
    );
  }
  const wrongBlueEvidence: DynamicReceipt = (bodies) => ({
    classification: { ...proposal(bodies).classification, evidenceRefs: ['fixture:other'] },
    variant: { ...blueMember(bodies), lifecycle: 'WORK_IN_PROGRESS' },
  });
  it.effect('rejects a matching blue identity attested with unrelated evidence', () =>
    Effect.gen(function* wrongEvidence() {
      const { calls, seed } = exerciseSeed(seedLimits, [
        ...replies.slice(0, variantAt),
        ['create-variant', wrongBlueEvidence],
      ]);
      expect((yield* Effect.flip(seed)).message).toBe(
        'Discovery fixture catalog-create-variant: unexpected owner receipt',
      );
      expect(calls).toHaveLength(variantAt + 1);
    }),
  );

  for (const [label, at, body] of [
    ['duplicate color', sizeAt - 1, { controlledValueRef: red, revision: 1 }],
    ['reused size definition', sizeAt, { attributeDefinitionRef: glaze, revision: 1 }],
    ['stale size definition', sizeAt, { attributeDefinitionRef: size, revision: 2 }],
    ['color reused as small', sizeAt + 1, { controlledValueRef: red, revision: 1 }],
    ['duplicate size', sizeAt + 2, { controlledValueRef: small, revision: 1 }],
    ['mismatched Unit', unitAt, { revision: 1, unit: ref('unit', fixtureId(108)) }],
    ['reused capacity definition', capacityAt, { attributeDefinitionRef: size, revision: 1 }],
    ['unconfirmed blue proposal', variantAt, { variant: last.created.product.variants[0] }],
    [
      'capacity applicability for color',
      overrideAt - 1,
      {
        ...applicability,
        attributeDefinitionRef: glaze,
        productLevel: false,
        productRef: last.productRef,
        variantLevel: true,
      },
    ],
    ['repeated override', overrideAt + 3, { ...values, attributeValueSetId: fixtureId(94) }],
    ['repeated size override', overrideAt + 4, { ...values, attributeValueSetId: fixtureId(100) }],
    ['repeated capacity override', overrideAt + 5, { ...values, attributeValueSetId: fixtureId(103) }],
    ['stale capacity allowance', axesAt + 3, { allowanceRevision: 2, changed: true, productRef: last.productRef }],
    ['stale axis', axesAt, { ...last.axes, axisRevision: 2 }],
    ['foreign allowance', axesAt + 1, { allowanceRevision: 1, changed: true, productRef }],
    ['stale size allowance', axesAt + 2, { allowanceRevision: 2, changed: true, productRef: last.productRef }],
    ['wrong blue confirmation', blueAt, last.confirmed],
    [
      'missing active blue',
      lastAction(updateAction),
      { changed: true, product: { ...last.active.product, revision: 3 } },
    ],
    ['missing plain variant display', authorityAt, { changes: axisChanges.toSpliced(7, 1) }],
    ['partial axis grants', lastAction(authorityAction), { changes }],
    [
      'duplicate capacity grant',
      authorityAt,
      { changes: axisChanges.with(6, { id: fixtureId(105), kind: 'FIELD_GRANT', revision: 1 }) },
    ],
    ['missing binding', authorityAt, { changes: axisChanges.slice(0, -1) }],
    ['wrong binding kind', authorityAt, { changes: axisChanges.with(10, { ...binding, kind: 'FIELD_GRANT' }) }],
    ['repeated binding identity', authorityAt, { changes: axisChanges.with(10, { ...binding, id: lookupGrantId }) }],
    ['later binding revision', authorityAt, { changes: axisChanges.with(10, { ...binding, revision: 2 }) }],
    ['noninitial English title revision', 14, { changed: true, revision: 2 }],
    ['foreign type', 7, { productTypeRef: { ...productTypeRef, tenantId: fixtureId(83) }, revision: 1 }],
    ['stale assignment', 8, { ...assigned, revision: 1 }],
    ['unresolved Product', 8, { ...assigned, unresolvedProductRefs: [productRef] }],
    ['wrong type', 8, { ...assigned, currentProductTypeRef: ref(typeResource, fixtureId(84)) }],
    ['Variant applicability', 9, { ...applicability, variantLevel: true }],
    ['another definition', 9, { ...applicability, attributeDefinitionRef: ref(definitionResource, fixtureId(85)) }],
    ['removed value', 10, { ...values, state: 'REMOVED' }],
    ['later value', 10, { ...values, revision: 2 }],
  ] as const) {
    it.effect(`stops at the first invalid receipt: ${label}`, () =>
      Effect.gen(function* rejectAttribute() {
        const { calls, seed } = exerciseSeed(seedLimits, replies, { at, reply: Response.json(body) });
        expect((yield* Effect.flip(seed)).message).toContain(unexpectedReceipt);
        expect(calls).toHaveLength(at + 1);
      }),
    );
  }

  for (const [label, at, action, body] of [
    ['stale competitor description', 36, localizeAction, { changed: true, revision: 2 }],
    ['inactive GTIN product', 45, updateAction, { ...products[4]?.active, changed: false }],
    ['Variant GTIN revision', 48, gtinAction, { revision: 2 }],
    ['partial GTIN grants', 49, authorityAction, { changes: changes.slice(1) }],
    ['duplicate GTIN grants', 49, authorityAction, { changes: changes.map(() => changes[0]) }],
    ['private SKU revision', 17, assignSkuAction, { revision: 2 }],
    ['dual SKU revision', 25, assignSkuAction, { revision: 2 }],
    ['partial dual grants', 26, authorityAction, { changes: changes.slice(1) }],
    ['duplicate dual grants', 26, authorityAction, { changes: changes.map(() => changes[0]) }],
    ['unchanged untyped decision', decisionAts[0], decideAction, { ...decision, changed: false }],
    ['revoked untyped decision', decisionAts[1], decideAction, { ...decision, decisionState: 'REVOKED' }],
    ['later untyped decision', decisionAts[2], decideAction, { ...decision, decisionRevision: 2 }],
    ['untyped decision for another Product', decisionAts[3], decideAction, { ...decision, productRef }],
  ] as const) {
    it.effect(`stops before activating the next control on ${label}`, () =>
      Effect.gen(function* rejectControlSku() {
        const { calls, seed } = exerciseSeed(seedLimits, replies, { at: at ?? -1, reply: Response.json(body) });
        expect((yield* Effect.flip(seed)).message).toBe(`Discovery fixture ${action}: unexpected owner receipt`);
        expect(calls).toHaveLength((at ?? -1) + 1);
      }),
    );
  }

  for (const [label, at, action, receipt] of [
    ['a foreign purchase Unit', pieceUnitAt, productUnitAction, purchaseUnit({ unit: foreignPieceUnit })],
    ['a purchase rule for another Unit', pieceUnitAt, productUnitAction, purchaseUnit({ ruleUnit: foreignPieceUnit })],
    ['a later purchase rule', pieceUnitAt, productUnitAction, purchaseUnit({ rule: 2 })],
    ['an already assigned purchase Unit', pieceUnitAt, productUnitAction, purchaseUnit({ assigned: true })],
    ['an unchanged private divisibility', divisibilityAts[0], assignUnit, divisibility({ changed: false })],
    ['a divisible dual Variant', divisibilityAts[1], assignUnit, divisibility({ divisible: true })],
    [
      'a divisibility for another Variant',
      divisibilityAts[2],
      assignUnit,
      divisibility({ targetId: hidden.variantRef.resourceId }),
    ],
    ['a later GTIN Variant divisibility', divisibilityAts[4], assignUnit, divisibility({ revision: 2 })],
    ['a later red rule revision', divisibilityAts[5], assignUnit, divisibility({ rule: 2 })],
    ['an unchanged blue divisibility', divisibilityAts[6], assignUnit, divisibility({ changed: false })],
  ] as const) {
    it.effect(`stops at the purchase Unit step on ${label}`, () =>
      Effect.gen(function* rejectPurchaseUnit() {
        const index = at ?? -1;
        const { calls, seed } = exerciseSeed(seedLimits, [...replies.slice(0, index), [action, receipt]]);
        expect((yield* Effect.flip(seed)).message).toBe(`Discovery fixture ${action}: unexpected owner receipt`);
        expect(calls).toHaveLength(index + 1);
      }),
    );
  }

  for (const [label, productId, variantId] of [
    ['repeated Product', fixtureId(0), fixtureId(11)],
    ['repeated Variant', fixtureId(10), fixtureId(1)],
    ['Product reused as Variant', fixtureId(10), fixtureId(0)],
  ] as const) {
    it.effect(`rejects a ${label} on the last receipt before activation`, () =>
      Effect.gen(function* rejectDuplicate() {
        const duplicate = mug(discoveryLimitCorpus.products[5], productId, variantId);
        const { calls, seed } = exerciseSeed(seedLimits, replies, {
          at: 5,
          reply: Response.json(duplicate.created),
        });
        expect((yield* Effect.flip(seed)).message).toContain('distinct Catalog identities');
        expect(calls).toHaveLength(6);
      }),
    );
  }
});

const createDefinition = 'create-package-definition';
const packageRequest = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));
const unitAssignmentReceipt = (unit: Schema.Json | undefined, fault?: string) =>
  Response.json({
    changed: fault !== 'unchanged',
    ruleRevision: { revision: fault === 'wrong rule' ? 2 : 1, rounding: 'UP', step: '1', unit },
    targetDivisibility:
      fault === 'missing assignment'
        ? undefined
        : {
            divisible: fault === 'divisible',
            revision: fault === 'assignment revision' ? 2 : 1,
            targetId: (fault === 'wrong variant' ? hidden : permitted).variantRef.resourceId,
            targetType: permitted.variantRef.resourceType,
            tenantId,
            unit: fault === 'wrong unit' ? ref(unitResource, hidden.variantRef.resourceId) : unit,
          },
    unit,
  });
/** The limit seeding creates the Tenant's one purchase Unit; the package seeding reuses it. */
const packageUnitRef = ref(unitResource, fixtureId(110));
const packageUnit = Schema.decodeUnknownSync(CreateProductUnitResultSchema)({
  ruleRevision: { revision: 1, rounding: 'UP', step: '1', unit: packageUnitRef },
  unit: packageUnitRef,
});
const exercisePackage = (fault?: string) => {
  const calls: { action: string; body: typeof packageRequest.Type }[] = [];
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const action = request.url.slice(request.url.lastIndexOf('/') + 1);
    const body = Schema.decodeUnknownSync(packageRequest)(await request.text());
    calls.push({ action, body });
    if (action === assignUnit) {
      return unitAssignmentReceipt(packageUnitRef, fault);
    }
    if (action === createDefinition || action === 'activate-package-definition') {
      const definitionRef = calls[1]?.body['definitionRef'];
      const other = ref('package-definition', hidden.variantRef.resourceId);
      const stage = action === createDefinition ? 'draft' : 'active';
      return Response.json({
        contentRevision: {
          resourceRef: fault === `${stage} content` ? other : definitionRef,
          revision: stage === 'draft' || fault === 'stale' ? 1 : 2,
        },
        definitionRef: fault === stage ? other : definitionRef,
      });
    }
    if (action === gtinAction) {
      return Response.json({ revision: fault === 'gtin' ? 2 : 1 });
    }
    return Response.json({ changes: fault === 'partial' ? changes.slice(1) : changes });
  };
  const seed = seedDiscoveryPackage(
    {
      compositionRevision,
      ownerBaseUrl,
      signBuyer: () => Effect.succeed(Redacted.make('Bearer catalog-tenant')),
      tenantId,
    },
    permittedSources,
    packageUnit,
  ).pipe(Effect.provide(discoveryOwnerActionLayer), Effect.provideService(FetchHttpClient.Fetch, send));
  return { calls, seed };
};

describe('Guest package GTIN', () => {
  it.effect('activates the permitted Variant package before confirming and granting its code', () =>
    Effect.gen(function* seedPackage() {
      const { calls, seed } = exercisePackage();
      const { contentRevision, packageDefinitionId } = yield* seed;
      expect(contentRevision).toBe(2);
      expect(calls.map(({ action }) => action)).toEqual([
        assignUnit,
        createDefinition,
        'activate-package-definition',
        gtinAction,
        authorityAction,
      ]);
      const definitionRef = ref('package-definition', packageDefinitionId);
      expect(calls[0]?.body).toStrictEqual({
        divisible: false,
        evidenceRefs,
        expectedSources: permittedSources,
        reason,
        target: {
          targetId: permitted.variantRef.resourceId,
          targetType: permitted.variantRef.resourceType,
          tenantId,
          unit: packageUnitRef,
        },
      });
      expect(calls[1]?.body).toMatchObject({
        content: {
          form: { productRef: permitted.productRef, variantRef: permitted.variantRef },
          unitRef: packageUnitRef,
        },
        definitionRef,
      });
      expect(calls[2]?.body['expectedCurrent']).toStrictEqual({ resourceRef: definitionRef, revision: 1 });
      expect(discoveryPackageGtin).toBe('4006381333931');
      expect(calls[3]?.body).toMatchObject({ code: discoveryPackageGtin, expectedRevision: 0 });
      expect(calls[3]?.body['target']).toStrictEqual({ kind: 'PACKAGE_LEVEL', packageDefinitionId, tenantId });
      const grant = (field: string, use: string) => ({
        decision: {
          revision: 1,
          state: 'GRANTED',
          target: {
            field,
            memberVariantId: permitted.variantRef.resourceId,
            resourceId: packageDefinitionId,
            resourceType: definitionRef.resourceType,
            scope: 'B2C_GUEST_DISCOVERY',
            tenantId,
          },
          use,
        },
        expectedRevision: 0,
        kind: 'FIELD_GRANT',
      });
      expect(calls[4]?.body['changes']).toMatchObject([
        grant('GTIN', 'LOOKUP'),
        grant('GTIN', 'MATCH'),
        grant('GTIN', 'DISPLAY'),
        grant('PACKAGE_ROLE', 'DISPLAY'),
      ]);
    }),
  );
  for (const [fault, count] of [
    ['unchanged', 1],
    ['wrong rule', 1],
    ['missing assignment', 1],
    ['divisible', 1],
    ['assignment revision', 1],
    ['wrong variant', 1],
    ['wrong unit', 1],
    ['draft', 2],
    ['draft content', 2],
    ['active', 3],
    ['active content', 3],
    ['stale', 3],
    ['gtin', 4],
    ['partial', 5],
  ] as const) {
    it.effect(`rejects a mismatched ${fault} receipt`, () =>
      Effect.gen(function* rejectPackage() {
        const { calls, seed } = exercisePackage(fault);
        expect((yield* Effect.flip(seed)).message).toContain(unexpectedReceipt);
        expect(calls).toHaveLength(count);
      }),
    );
  }
});

const categoryType = 'product-category';
const guestName = 'Porcelánové hrnky';
const hiddenName = 'Porcelánové šálky';
const categoryReceipt = (name: string, resourceId: string, hierarchyRevision: number) => ({
  category: { ...category.category, categoryRef: ref(categoryType, resourceId), name },
  changed: true,
  hierarchyRevision,
});
const permittedCategory = '66666666-6666-4666-8666-666666666666';
const hiddenCategory = '77777777-7777-4777-8777-777777777777';
const guestRoot = categoryReceipt(guestName, permittedCategory, 2);
const hiddenRoot = categoryReceipt(hiddenName, hiddenCategory, 3);
const limitRoots = discoveryLimitCorpus.categories.map((name, index) =>
  categoryReceipt(name, fixtureId(20 + index), 4 + index),
);
const limitCategoryIds = limitRoots.map(({ category: root }) => root.categoryRef.resourceId);
const browseCategory = fixtureId(23);
const browseRoot = categoryReceipt('Keramika', browseCategory, 7);
const browseChild = fixtureId(24);
const childReceipt = categoryReceipt('Servírování', browseChild, 8);
const child = { ...childReceipt, category: { ...childReceipt.category, parentRef: browseRoot.category.categoryRef } };
const assignAction = 'add-product-category-assignment';
const assignment = {
  assignmentRevision: 1,
  categoryRef: child.category.categoryRef,
  changed: true,
  productRef: permitted.productRef,
};
const hiddenAssignment = { ...assignment, assignmentRevision: 2, productRef: hidden.productRef };
const authority = Array.from({ length: 23 }, (_, index) => ({
  id: fixtureId(30 + index),
  kind: index < 6 ? 'LOCALIZED_LABEL' : 'FIELD_GRANT',
  revision: 1,
}));
const exerciseCategories = (override?: Override) =>
  exerciseSeed(
    (access) =>
      seedDiscoveryCategories(access, {
        hidden: hidden.productRef.resourceId,
        hiddenVariant: hidden.variantRef.resourceId,
        permitted: permitted.productRef.resourceId,
        permittedVariant: permitted.variantRef.resourceId,
      }),
    [
      [createAction, guestRoot],
      [createAction, hiddenRoot],
      ...limitRoots.map((root) => [createAction, root] as const),
      [createAction, browseRoot],
      [createAction, child],
      [assignAction, assignment],
      [assignAction, hiddenAssignment],
      [authorityAction, { changes: authority }],
    ],
    override,
  );

describe('Guest Czech categories', () => {
  it.effect('assigns both mugs only to the same facet-only child and keeps the hidden control undisclosed', () =>
    Effect.gen(function* seedRoots() {
      const { calls, seed } = exerciseCategories();
      const effectiveFrom = DateTime.formatIso(yield* DateTime.now);
      expect(yield* seed).toStrictEqual({
        browseCategory,
        browseChild,
        hiddenCategory,
        limitCategoryIds,
        permittedCategory,
      });
      expect(calls.map(({ url }) => url.split('/').at(-1))).toEqual([
        ...Array.from({ length: 7 }, () => createAction),
        assignAction,
        assignAction,
        authorityAction,
      ]);
      const resourceType = 'commerce.catalog.product-category';
      const locale = 'cs-CZ';
      const approve = (resourceId: string, label: string) => ({
        decision: { label, locale, resourceId, resourceType, revision: 1, state: 'APPROVED', tenantId },
        expectedRevision: 0,
        kind: 'LOCALIZED_LABEL',
      });
      const grant = (resourceId: string, target: { field: string; language?: string }, use: string) => ({
        decision: {
          effectiveFrom,
          revision: 1,
          state: 'GRANTED',
          target: { ...target, resourceId, resourceType, scope: 'B2C_GUEST_DISCOVERY', tenantId },
          use,
        },
        evidenceRefs,
        expectedRevision: 0,
        kind: 'FIELD_GRANT',
      });
      expect(calls.map(({ body }) => body)).toStrictEqual([
        { name: guestName, reason },
        { name: hiddenName, reason },
        ...discoveryLimitCorpus.categories.map((name) => ({ name, reason })),
        { name: 'Keramika', reason },
        { name: 'Servírování', parentRef: browseRoot.category.categoryRef, reason },
        { categoryRef: child.category.categoryRef, productRef: permitted.productRef, reason },
        { categoryRef: child.category.categoryRef, productRef: hidden.productRef, reason },
        {
          changes: [
            approve(permittedCategory, guestName),
            approve(hiddenCategory, hiddenName),
            ...limitRoots.map(({ category: root }) => approve(root.categoryRef.resourceId, root.name)),
            approve(browseCategory, 'Keramika'),
            grant(browseCategory, { field: 'CATEGORY_IDENTITY' }, 'FACET'),
            grant(browseChild, { field: 'CATEGORY_IDENTITY' }, 'FACET'),
            ...[permittedCategory, ...limitCategoryIds, browseCategory].flatMap((id) => [
              grant(id, { field: 'CATEGORY_IDENTITY' }, 'DISPLAY'),
              grant(id, { field: 'CATEGORY_LABEL', language: locale }, 'DISPLAY'),
              grant(id, { field: 'CATEGORY_LABEL', language: locale }, 'MATCH'),
            ]),
          ],
          reason,
        },
      ]);
    }),
  );
  for (const [label, at, body] of [
    ['duplicate root', 1, categoryReceipt(hiddenRoot.category.name, permittedCategory, 3)],
    ['retired control', 1, { ...hiddenRoot, category: { ...hiddenRoot.category, lifecycle: 'RETIRED' } }],
    [
      'wrong tenant',
      0,
      {
        ...guestRoot,
        category: { ...guestRoot.category, categoryRef: ref(categoryType, permittedCategory, hiddenCategory) },
      },
    ],
    [
      'limit root reused from hidden control',
      4,
      categoryReceipt(discoveryLimitCorpus.categories[2], hiddenCategory, 6),
    ],
    ['reused browse root', 5, categoryReceipt('Keramika', permittedCategory, 7)],
    ['stale root hierarchy', 5, { ...browseRoot, hierarchyRevision: 6 }],
    ['skipped child hierarchy', 6, { ...child, hierarchyRevision: 9 }],
    ['missing parent', 6, childReceipt],
    ['wrong parent', 6, { ...child, category: { ...child.category, parentRef: guestRoot.category.categoryRef } }],
    [
      'reused child identity',
      6,
      { ...child, category: { ...child.category, categoryRef: browseRoot.category.categoryRef } },
    ],
    ['retired child', 6, { ...child, category: { ...child.category, lifecycle: 'RETIRED' } }],
    ['unchanged hidden assignment', 8, { ...hiddenAssignment, changed: false }],
    ['stale hidden assignment', 8, { ...hiddenAssignment, assignmentRevision: 1 }],
    ['repeated permitted product', 8, { ...hiddenAssignment, productRef: permitted.productRef }],
    ['hidden assigned to root', 8, { ...hiddenAssignment, categoryRef: browseRoot.category.categoryRef }],
    ['unchanged assignment', 7, { ...assignment, changed: false }],
    ['wrong assignment revision', 7, { ...assignment, assignmentRevision: 2 }],
    ['wrong assigned product', 7, { ...assignment, productRef: hidden.productRef }],
    ['wrong assigned category', 7, { ...assignment, categoryRef: guestRoot.category.categoryRef }],
    ['duplicate decision', 9, { changes: authority.with(16, { id: fixtureId(36), kind: 'FIELD_GRANT', revision: 1 }) }],
    ['missing grant', 9, { changes: authority.slice(0, -1) }],
    ['misordered decisions', 9, { changes: authority.toReversed() }],
  ] as const) {
    it.effect(`rejects ${label}`, () =>
      Effect.gen(function* rejectRoot() {
        const { calls, seed } = exerciseCategories({ at, reply: Response.json(body) });
        expect((yield* Effect.flip(seed)).message).toContain(unexpectedReceipt);
        expect(calls).toHaveLength(at + 1);
      }),
    );
  }
});

describe('Private Product Attribute Definition', () => {
  const definition = ref(definitionResource, fixtureId(80));
  const exerciseDefinition = (attributeDefinitionRef = definition, revision = 1) =>
    exerciseSeed(seedDiscoveryPrivateDefinition, [[definitionAction, { attributeDefinitionRef, revision }]]);

  it.effect('returns only the owner ref without assigning a value or granting discovery rights', () =>
    Effect.gen(function* seedDefinition() {
      const { calls, seed } = exerciseDefinition();
      expect(yield* seed).toStrictEqual(definition);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url.split('/').at(-1)).toBe(definitionAction);
      expect(calls[0]?.headers.get('authorization')).toBe('Bearer catalog-tenant-1');
      expect(calls[0]?.body).toStrictEqual({
        label: 'Interníkartonáž',
        levels: ['PRODUCT'],
        meaning: 'Internal carton description for the Product',
        multiplicity: 'SINGLE',
        reason,
        specialStates: [],
        valueKind: 'TEXT',
      });
    }),
  );
  for (const [label, resource, revision] of [
    ['foreign tenant', { ...definition, tenantId: fixtureId(81) }, 1],
    ['wrong type', permitted.productRef, 1],
    ['noncanonical identity', { ...definition, resourceId: permitted.productRef.resourceId.toUpperCase() }, 1],
    ['later revision', definition, 2],
  ] as const) {
    it.effect(`rejects ${label}`, () =>
      Effect.gen(function* rejectDefinition() {
        const { calls, seed } = exerciseDefinition(resource, revision);
        expect((yield* Effect.flip(seed)).message).toContain(definitionAction);
        expect(calls).toHaveLength(1);
      }),
    );
  }
});
