import { Effect, Match, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';

import { openShellClient } from '../search-local/session.mts';
import { ProofRecorder, ProofRecorderLive } from './report.mts';
import { createTextProducts, retireTextProducts } from './text-products.mts';

/*
 * The run's text Products against a fake Catalog: a Product whose SKU an owner refuses after it became ACTIVE is kept
 * out of the checks but still retired, so the proof never leaves a live run Product on the Demo storefront.
 */

const shellOrigin = 'https://shell.invalid';
const compositionRevision = 'a'.repeat(64);
const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const runId = '2324e814-2274-41bc-92bf-10803cb30c8a';
const instant = '2026-01-01T00:00:00.000Z';
const catalog = { moduleId: 'commerce.catalog', tenantId };
const ids = {
  code: { product: 'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9', variant: '8715a75f-28d9-46e9-8be8-0d337d03672b' },
  word: { product: 'e29a7891-69c0-47e3-a14a-fab9c5e1b4e1', variant: 'add6e223-5aff-4fc7-b9bd-bbfc7d4920ca' },
} as const;
const names = { code: 'Testovací produkt kodzz', word: 'Dřevěný stůl zz' } as const;
const keyOf = (name: string) => (name === names.code ? 'code' : 'word');
const productRef = (key: 'code' | 'word') => ({
  ...catalog,
  resourceId: ids[key].product,
  resourceType: 'commerce.catalog.product',
});
const variantRef = (key: 'code' | 'word') => ({
  ...catalog,
  resourceId: ids[key].variant,
  resourceType: 'commerce.catalog.variant',
});
const keyOfProduct = (resourceId: string) => (resourceId === ids.code.product ? 'code' : 'word');
const product = (key: 'code' | 'word', lifecycle: string, revision: number) => ({
  catalogReady: lifecycle !== 'DRAFT',
  createdAt: instant,
  lifecycle,
  name: names[key],
  productRef: productRef(key),
  revision,
  updatedAt: instant,
  variants: [
    {
      lifecycle: 'WORK_IN_PROGRESS',
      productRef: productRef(key),
      variantId: ids[key].variant,
      variantRef: variantRef(key),
    },
  ],
});

const reply = (value: Schema.JsonObject, status = 200) => Response.json(value, { status });
const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const productIdOf = (body: Schema.JsonObject) =>
  Schema.decodeUnknownSync(Schema.Struct({ productRef: ProductRefSchema }))(body).productRef.resourceId;
const nameOf = (body: Schema.JsonObject) => Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }))(body).name;
const grantReceipt = {
  changes: ['00000001', '00000002', '00000003', '00000004'].map((prefix) => ({
    id: `${prefix}-0000-4000-8000-000000000000`,
    kind: 'FIELD_GRANT',
    revision: 1,
  })),
};

const exercise = (sku: 'granted' | 'refused') =>
  Effect.gen(function* textProducts() {
    const retired: { readonly expectedRevision: unknown; readonly productId: string }[] = [];
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const body = decodeBody(await request.text());
      return Match.value(new URL(request.url).pathname).pipe(
        Match.when('/shell-super-app-api/auth/gateway-context', () =>
          reply({ apiBaseUrl: '/catalog-api', compositionRevision, expiresAt: 2_000_000_000, token: 'unused' }),
        ),
        Match.when('/catalog-api/catalog/actions/create-product', () => {
          const key = keyOf(nameOf(body));
          return reply({ product: product(key, 'DRAFT', 1), variantId: ids[key].variant });
        }),
        Match.when('/catalog-api/catalog/actions/set-product-localized-facts', () =>
          reply({ changed: true, revision: 1 }),
        ),
        Match.when('/catalog-api/catalog/actions/govern-variant-axes', () =>
          reply({
            axisRevision: 1,
            changed: true,
            productRef: productRef(keyOfProduct(productIdOf(body))),
          }),
        ),
        Match.when('/catalog-api/catalog/actions/confirm-variant-combination', () => {
          const key = keyOfProduct(productIdOf(body));
          return reply({
            changed: true,
            combinationAxisRevision: 1,
            combinationKey: 'b'.repeat(64),
            variant: {
              lifecycle: 'ACTIVE',
              productRef: productRef(key),
              variantId: ids[key].variant,
              variantRef: variantRef(key),
            },
            variantRevision: 2,
          });
        }),
        Match.when('/catalog-api/catalog/actions/update-product', () =>
          reply({ changed: true, product: product(keyOfProduct(productIdOf(body)), 'ACTIVE', 2) }),
        ),
        Match.when('/catalog-api/catalog/actions/assign-sku', () =>
          sku === 'refused' ? reply({}, 403) : reply({ revision: 1 }),
        ),
        Match.when('/catalog-api/catalog/actions/govern-discovery-authority', () => reply(grantReceipt)),
        Match.when('/catalog-api/catalog/actions/retire-product', () => {
          const productId = productIdOf(body);
          retired.push({ expectedRevision: body['expectedRevision'], productId });
          return reply({ product: product(keyOfProduct(productId), 'RETIRED', 3) });
        }),
        Match.orElse((path) => {
          throw new Error(`unexpected request ${path}`);
        }),
      );
    };
    const http = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, send));
    const client = yield* http(openShellClient(shellOrigin));
    const session = {
      client,
      compositionRevision,
      email: 'owner@example.invalid',
      principalId: runId,
      shellOrigin,
      tenantId,
    };
    const input = { runId, session };
    const created = yield* http(
      createTextProducts(input, [
        { key: 'word', name: names.word, servedBy: 'zz' },
        { key: 'code', name: names.code, servedBy: 'kodzz', sku: 'KODZZ' },
      ]),
    );
    yield* http(retireTextProducts(input, created.active));

    expect(created.active.map(({ productId }) => productId)).toEqual([ids.word.product, ids.code.product]);
    expect(created.usable.map(({ productId }) => productId)).toEqual(
      sku === 'granted' ? [ids.word.product, ids.code.product] : [ids.word.product],
    );
    expect(retired).toEqual([
      { expectedRevision: 2, productId: ids.word.product },
      { expectedRevision: 2, productId: ids.code.product },
    ]);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.find(({ step }) => step === `give product "${names.code}" its SKU`)?.verdict).toBe(
      sku === 'granted' ? 'PASS' : 'FAIL',
    );
    expect(checks.filter(({ phase }) => phase === 'cleanup').map(({ verdict }) => verdict)).toEqual(['PASS', 'PASS']);
  }).pipe(Effect.provide(ProofRecorderLive));

it.effect('uses and retires every Product the run made ACTIVE', () => exercise('granted'));
it.effect('retires an ACTIVE Product whose SKU was refused without letting a check use it', () => exercise('refused'));
