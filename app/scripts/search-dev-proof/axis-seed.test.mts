import { Layer, Effect, Ref, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { openShellClient } from '../search-local/session.mts';
import type { AxisFixture } from './axis-fixture.mts';
import { cleanAxisRun, emptyPopulation, newLedger } from './axis-seed.mts';
import type { AxisRun } from './axis-seed.mts';
import { StorefrontClientFileSchema } from './config.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

/*
 * The axis run's cleanup against a scripted Catalog: every guest grant it recorded is revoked at revision 2, every
 * Variant it added is retired at the revision Catalog reports, every merchant Unit at its current revision; each
 * removal is one recorded check, and one refused removal never stops the others.
 */

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const compositionRevision = 'a'.repeat(64);
const shellOrigin = 'https://shell.invalid';
const id = (n: number) => `b0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const productId = id(1);
const variantId = id(2);
const catalogRef = <Type extends string>(resourceType: Type, resourceId: string) =>
  ({ moduleId: 'commerce.catalog', resourceId, resourceType, tenantId }) as const;
const unitRef = (n: number) => catalogRef('commerce.catalog.unit', id(n));
const Body = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const Revoked = Schema.Struct({
  changes: Schema.Array(
    Schema.Struct({
      decision: Schema.Struct({
        grantId: Schema.String.pipe(Schema.brand('TestGrantId')),
        revision: Schema.Number,
        state: Schema.String,
      }),
      expectedRevision: Schema.Number,
    }),
  ),
});
const Retired = Schema.Struct({ expectedVariantRevision: Schema.Number });
const UnitRetired = Schema.Struct({
  expectedRevision: Schema.Number,
  unitRef: Schema.Record(Schema.String, Schema.String),
});

const variantTarget = (field: string) => ({
  ...catalogRef('commerce.catalog.variant', variantId),
  field,
  memberVariantId: variantId,
  scope: 'B2C_GUEST_DISCOVERY',
});
const axisGrant = { target: { ...variantTarget('VARIANT_AXIS_VALUE'), attributeDefinitionId: id(9) }, use: 'FACET' };
const identityGrant = { target: variantTarget('VARIANT_IDENTITY'), use: 'DISPLAY' };

const definition = (n: number) => ({
  attributeDefinitionRef: catalogRef('commerce.catalog.attribute-definition', id(n)),
  revision: 1,
});
const productTypeRef = (n: number) => catalogRef('commerce.catalog.product-type', id(n));
const fixture: AxisFixture = {
  definitions: {
    colour: definition(60),
    distance: definition(61),
    finish: definition(62),
    pattern: definition(63),
    size: definition(64),
  },
  productTypes: {
    colourAndSize: productTypeRef(65),
    distance: productTypeRef(66),
    finishAndPattern: productTypeRef(67),
  },
  units: { cm: { revision: 1, unitRef: unitRef(68) }, mm: { revision: 1, unitRef: unitRef(69) } },
};

const clean = (refuseVariant: boolean) => {
  const bodies = new Map<string, string[]>();
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith('gateway-context')) {
      return Response.json({ apiBaseUrl: '/catalog-api', compositionRevision, expiresAt: 2_000_000_000, token: 'x' });
    }
    const slug = pathname.split('/').at(-1) ?? '';
    const body = await request.text();
    bodies.set(slug, [...(bodies.get(slug) ?? []), body]);
    if (slug === 'govern-discovery-authority') {
      const { changes } = Schema.decodeUnknownSync(Revoked)(Schema.decodeUnknownSync(Body)(body));
      return Response.json({
        changes: changes.map(({ decision }) => ({
          id: decision.grantId,
          kind: 'FIELD_GRANT',
          revision: decision.revision,
        })),
      });
    }
    if (slug === 'variant-detail') {
      return Response.json({
        record: { gtins: [], lifecycleState: 'ACTIVE', names: [], productId, revision: '4', skus: [], variantId },
      });
    }
    if (slug === 'retire-variant') {
      return refuseVariant
        ? new Response(null, { status: 503 })
        : Response.json({
            variant: {
              lifecycle: 'RETIRED',
              productRef: catalogRef('commerce.catalog.product', productId),
              variantId,
              variantRef: catalogRef('commerce.catalog.variant', variantId),
            },
          });
    }
    const retired = Schema.decodeUnknownSync(UnitRetired)(Schema.decodeUnknownSync(Body)(body));
    return Response.json({ revision: retired.expectedRevision + 1, unit: retired.unitRef });
  };
  return Effect.gen(function* exercise() {
    const services = yield* Layer.build(Layer.merge(FetchHttpClient.layer, SecureRandom.layerWebCrypto));
    const session = {
      client: yield* openShellClient(shellOrigin).pipe(Effect.provideContext(services)),
      compositionRevision,
      email: 'owner@example.invalid',
      principalId: 'owner',
      shellOrigin,
      tenantId,
    };
    const ledger = yield* newLedger;
    yield* Ref.set(ledger.grants, [
      { grantId: id(20), ...axisGrant },
      { grantId: id(21), ...identityGrant },
    ]);
    yield* Ref.set(ledger.variants, [{ productId, retired: yield* Ref.make(false), variantId }]);
    yield* Ref.set(ledger.units, [
      { revision: yield* Ref.make(2), unitRef: unitRef(30) },
      { revision: yield* Ref.make(1), unitRef: unitRef(31) },
    ]);
    const state: AxisRun = {
      client: yield* Schema.decodeUnknownEffect(StorefrontClientFileSchema)({
        clientId: id(43),
        marketId: id(40),
        secret: 'unused',
        sellingLegalEntityId: id(41),
        storefrontAppId: 'shop',
        storefrontApplicationId: id(42),
      }),
      fixture,
      ledger,
      run: { runId: id(50), session },
      token: 'zkabcdefghij',
    };
    yield* cleanAxisRun(state).pipe(Effect.provideContext(services));
    const checks = yield* (yield* ProofRecorder).checks;
    return { bodies, checks: checks.map(({ phase, step, verdict }) => [phase, step, verdict]) };
  }).pipe(
    Effect.provideService(FetchHttpClient.Fetch, send),
    Effect.provideServiceEffect(ProofRecorder, proofRecorder),
  );
};

it.effect(
  'revokes every recorded grant and retires the added Variant and the merchant Units, each a recorded check',
  () =>
    Effect.gen(function* cleaned() {
      const { bodies, checks } = yield* clean(false);
      expect(checks).toEqual([
        ['cleanup', 'axis: revoke guest field grants 1-2', 'PASS'],
        ['cleanup', `axis: retire Variant ${variantId}`, 'PASS'],
        ['cleanup', `axis: retire Unit ${id(30)}`, 'PASS'],
        ['cleanup', `axis: retire Unit ${id(31)}`, 'PASS'],
      ]);
      const [revoke] = bodies.get('govern-discovery-authority') ?? [];
      const { changes } = yield* Schema.decodeUnknownEffect(Revoked)(
        yield* Schema.decodeUnknownEffect(Body)(revoke ?? ''),
      );
      expect(
        changes.map(({ decision, expectedRevision }) => [
          decision.grantId,
          decision.state,
          decision.revision,
          expectedRevision,
        ]),
      ).toEqual([
        [id(20), 'REVOKED', 2, 1],
        [id(21), 'REVOKED', 2, 1],
      ]);
      const [variant] = bodies.get('retire-variant') ?? [];
      expect(
        (yield* Schema.decodeUnknownEffect(Retired)(yield* Schema.decodeUnknownEffect(Body)(variant ?? '')))
          .expectedVariantRevision,
      ).toBe(4);
      expect(
        (bodies.get('retire-configuration-unit') ?? []).map(
          (body) => Schema.decodeUnknownSync(UnitRetired)(Schema.decodeUnknownSync(Body)(body)).expectedRevision,
        ),
      ).toEqual([2, 1]);
    }),
);

it.effect('records a refused removal as FAIL and still removes everything after it', () =>
  Effect.gen(function* refused() {
    const { checks } = yield* clean(true);
    expect(checks).toEqual([
      ['cleanup', 'axis: revoke guest field grants 1-2', 'PASS'],
      ['cleanup', `axis: retire Variant ${variantId}`, 'FAIL'],
      ['cleanup', `axis: retire Unit ${id(30)}`, 'PASS'],
      ['cleanup', `axis: retire Unit ${id(31)}`, 'PASS'],
    ]);
  }),
);

it('reads an empty Cart population from the basis digest alone', () => {
  const empty = 'a117288688ad59388f308b82aa30755bcd67d6461625521d70a42c11912dcc05';
  expect(emptyPopulation(`cart:v2:${tenantId}:7:${empty}`)).toBe(true);
  expect(emptyPopulation(`cart:v2:${tenantId}:7:${'d'.repeat(64)}`)).toBe(false);
});
