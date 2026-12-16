import { createHash } from 'node:crypto';

import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CatalogSearchCandidateSchema } from '../../packages/catalog-selection-contracts/src/domain/catalog-search-facts.ts';
import { catalogSearchDocumentDigestInput } from '../../packages/catalog-selection-contracts/src/domain/catalog-search-source-contract.ts';
import {
  catalogEvidence,
  decodeCapacityFixtureManifest,
  decodeCapacityQuestion,
} from '../bench/search-foundation/manifest.mts';
import { gtin13 } from '../search-local/seed-data.mts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const locale = 'cs-CZ';
const query = 'DRILL-01';
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: id(2),
  resourceType: 'commerce.catalog.product',
  tenantId,
};
const member = (n: number, sku: string, display: boolean) => {
  const variantRef = { ...productRef, resourceId: id(n), resourceType: 'commerce.catalog.variant' };
  const target = { kind: 'VARIANT', variantRef };
  return {
    axes: [],
    codes: [
      { _tag: 'CURRENT_SKU', comparisonKey: sku, sourceRevision: 1, target, uses: ['LOOKUP', 'MATCH'] },
      {
        _tag: 'HISTORICAL_SKU',
        comparisonKey: `OLD-${sku}`,
        sourceRevision: 1,
        target,
        uses: display ? ['MATCH'] : ['LOOKUP'],
      },
    ],
    effectiveValues: [],
    identityUses: display ? ['DISPLAY', 'MATCH'] : ['MATCH'],
    lifecycle: 'ACTIVE',
    packages: [],
    productRef,
    revision: 3,
    variantRef,
  };
};
const anchor = member(3, query, true);
const hidden = member(4, 'DRILL-02', false);
const classification = { assignments: 1, hierarchy: 1 };
const digest = 'a'.repeat(64);
const empty = { digest, state: 'ESTABLISHED_EMPTY' };
const present = { digest, state: 'PRESENT' };
const candidate = {
  _tag: 'CANDIDATE',
  brand: { kind: 'UNKNOWN' },
  categories: { ancestors: [], direct: [], revision: classification },
  docDigest: digest,
  lifecycle: 'ACTIVE',
  locale,
  productRef,
  productValues: [],
  title: { locale, revision: 5, text: 'Vrtačka', uses: ['DISPLAY', 'MATCH'] },
  validUntil: { kind: 'UNBOUNDED' },
  variants: [anchor, hidden],
  vector: {
    attributes: empty,
    brand: empty,
    classification,
    codes: present,
    localized: { revision: 5, state: 'PRESENT' },
    measurementUnits: empty,
    members: present,
    packages: empty,
    product: 8,
    publicFields: present,
  },
};
const product = {
  productRef,
  revision: 8,
  variants: candidate.variants.map(({ revision, variantRef }) => ({ revision, variantRef })),
};
const manifest = Effect.gen(function* fixture() {
  const question = yield* decodeCapacityQuestion({
    class: 'storefront.full',
    cohort: 'variants-1000',
    expect: {
      products: {
        firstCode: { code: 'SKU', variantId: anchor.variantRef.resourceId },
        firstProductId: productRef.resourceId,
      },
      state: 'results',
    },
    id: 'sf.full.variants.sku-current',
    request: { locale, query },
  });
  return yield* decodeCapacityFixtureManifest(
    JSON.stringify({
      fixtureId: 'catalog',
      kind: 'ontos.search-capacity.fixture',
      population: {
        categoryDepth: 0,
        locales: [locale],
        longestTextCharacters: 7,
        maxCodesPerProduct: 4,
        maxVariantsPerProduct: 2,
        products: 1,
        staffUnits: 0,
        variants: 2,
      },
      questions: [question],
      schemaVersion: 1,
      seed: { digest, generator: 'catalog', seed: 1 },
      staff: { accounts: [] },
      storefront: { storefrontAppId: 'shop', tenantId },
      unmeasured: [],
    }),
  );
});
const digestFor = (source: Readonly<Record<string, Schema.Json>>) =>
  Schema.decodeUnknownEffect(CatalogSearchCandidateSchema)(source).pipe(
    Effect.flatMap((row) => Effect.fromResult(catalogSearchDocumentDigestInput(row))),
    Effect.map((input) => createHash('sha256').update(input).digest('hex')),
  );
const readRaw = (searchCandidate: Schema.Json, owner = product) =>
  manifest.pipe(
    Effect.flatMap((fixture) =>
      catalogEvidence(JSON.stringify({ products: [owner], searchCandidate, tenantId }), fixture),
    ),
  );

const read = (source: Readonly<Record<string, Schema.Json>>, owner = product) =>
  digestFor(source).pipe(Effect.flatMap((docDigest) => readRaw({ ...source, docDigest }, owner)));

describe('capacity Catalog owner evidence', () => {
  it.effect('counts the full 1,000-member, 4,000-code source row without publishing its contents', () =>
    Effect.gen(function* fullRow() {
      const variants = Array.from({ length: 1000 }, (_, index) => {
        const sku = index === 0 ? query : `SKU-${String(index)}`;
        const variant = member(index + 3, sku, true);
        const target = { kind: 'VARIANT', variantRef: variant.variantRef };
        const code = { sourceRevision: 1, target, uses: ['LOOKUP', 'MATCH'] };
        return {
          ...variant,
          codes: [
            { ...code, _tag: 'CURRENT_SKU', comparisonKey: sku },
            { ...code, _tag: 'HISTORICAL_SKU', comparisonKey: `OLD-${sku}` },
            { ...code, _tag: 'HISTORICAL_SKU', comparisonKey: `FIRST-${sku}` },
            { ...code, _tag: 'CONFIRMED_GTIN', digits: gtin13(400_000_000_000 + index) },
          ],
        };
      });
      const owner = { ...product, variants: variants.map(({ revision, variantRef }) => ({ revision, variantRef })) };
      const receipt = yield* read({ ...candidate, variants }, owner);
      expect(receipt.digest).toMatch(/^[a-f0-9]{64}$/u);
      expect(receipt).toEqual({
        digest: receipt.digest,
        maxVariantsPerProduct: 1000,
        products: 1,
        searchableCodes: 4000,
        searchableVariants: 1000,
        validUntilEpochMs: null,
        variants: 1000,
      });
    }),
  );
  it.effect('counts current lookups but not MATCH-only codes or historical lookups with hidden targets', () =>
    Effect.gen(function* counts() {
      expect(yield* read(candidate)).toMatchObject({ searchableCodes: 2, searchableVariants: 2 });
    }),
  );
  it.effect('binds the expiry and every unprobed grant to the owner document digest', () =>
    Effect.gen(function* alteredCandidate() {
      const bounded = { ...candidate, validUntil: { at: '2027-01-01T00:00:00.123Z', kind: 'BOUNDED' } };
      expect((yield* read(bounded)).validUntilEpochMs).toBe(1_798_761_600_123);
      const docDigest = yield* digestFor(bounded);
      const codes = anchor.codes.map((code) => ({ ...code, uses: ['LOOKUP', 'MATCH'] }));
      const altered = { ...bounded, variants: [{ ...anchor, codes }, hidden] };
      expect((yield* read(altered)).searchableCodes).toBe(3);
      for (const forged of [{ ...altered, docDigest }, { ...candidate, docDigest }, candidate]) {
        expect(Schema.isSchemaError(yield* Effect.flip(readRaw(forged)))).toBe(true);
      }
    }),
  );
  it.effect('rejects revision, tenant, membership, SKU, locale and strict source shape drift', () =>
    Effect.gen(function* rejectDrift() {
      for (const result of [
        read(candidate, { ...product, revision: 9 }),
        read({ ...candidate, variants: [{ ...anchor, revision: 4 }, hidden] }),
        read(candidate, { ...product, productRef: { ...productRef, tenantId: id(9) } }),
        read({ ...candidate, variants: [anchor, member(5, 'DRILL-02', false)] }),
        read({ ...candidate, variants: [member(3, 'OTHER', true), hidden] }),
        read({ ...candidate, locale: 'en-US', title: { ...candidate.title, locale: 'en-US' } }),
        read({ ...candidate, unexpected: true }),
      ]) {
        expect(Schema.isSchemaError(yield* Effect.flip(result))).toBe(true);
      }
    }),
  );
});
