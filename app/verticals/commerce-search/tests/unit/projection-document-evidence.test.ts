import {
  GuestCoverageBuildIdSchema,
  GuestCoverageBuildResponseSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import type { CatalogSearchRefIdentity } from '@app/catalog-selection-contracts/catalog-search-member';
import {
  CoreSearchProjectionStore,
  makeInMemoryCoreSearchProjectionStore,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import type { CoreSearchProjectionDocument, CoreSearchProjectionRegistration } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchStructuredProfileSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredHit,
  CoreSearchStructuredOccurrence,
  CoreSearchStructuredOccurrenceDecision,
  CoreSearchStructuredPageRequestInput,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStructuredSearch } from '@app/core-runtime/search/structured/in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { Effect, Option, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { discoveryFieldRole } from '../../src/configuration/policy/profile.ts';
import { facetKeyOf } from '../../src/facets/model.ts';
import { buildDiscoveryDocument, decodeDiscoveryDirectCategoryIds } from '../../src/projection/document/build.ts';
import type { DiscoveryDocumentInput } from '../../src/projection/document/build.ts';
import { decodeDiscoveryCodeMatch, decodeDiscoveryOccurrence } from '../../src/projection/document/evidence.ts';
import { structuredHitObservations, structuredMatchEvidence } from '../../src/query/j-consumer/evidence.ts';
import { discoveryProjectionUnit, discoveryProjectionWorker } from '../../src/projection/run/registration.ts';

/*
 * A heavy Product at Core's logical bounds: 1,000 Variants with 4,000 codes, long texts in two
 * locales, a long descriptive attribute text on every Variant and more than 64 category labels and
 * facet values. It projects without truncation, and Core decides its evidence over every occurrence.
 * Catalog's discovery row carries no document representation (identity, representation revision,
 * locus), so a document fragment is not part of this projection and is not proven here.
 */

const MEMBERS = 1000;
const DIRECT_CATEGORIES = 40;
const CATALOG = 'commerce.catalog' as const;
const VARIANT = 'VARIANT';
const DISPLAY = 'DISPLAY';
const LOOKUP = 'LOOKUP';
const MATCH = 'MATCH';
const FACET = 'FACET';
const EXACT = 'EXACT';
const TEXT = 'TEXT';
const PRESENT = 'PRESENT';
const shown = [MATCH, DISPLAY, FACET];

const hex = (value: number, width: number) => value.toString(16).padStart(width, '0');
const uuid = (kind: number, ordinal: number) => `${hex(kind, 8)}-0000-4000-8000-${hex(ordinal, 12)}`;
const tenantId = uuid(10, 0);
const laneId = uuid(11, 0);
const storefrontId = 'shop-heavy';
const ref = <const Kind extends string>(kind: Kind, ordinal: number, family: number) => ({
  moduleId: CATALOG,
  resourceId: uuid(family, ordinal),
  resourceType: `commerce.catalog.${kind}` as const,
  tenantId,
});
const productRef = ref('product', 1, 1);
const variantRef = (ordinal: number) => ref('variant', ordinal, 2);
const colorAxis = ref('attribute-definition', 1, 3);
const sizeAxis = ref('attribute-definition', 2, 3);
const manual = ref('attribute-definition', 3, 3);
const brandRef = ref('brand', 1, 4);
const directRef = (ordinal: number) => ref('product-category', ordinal, 5);
const ancestorRef = (ordinal: number) => ref('product-category', ordinal, 6);
const memberKey = (ordinal: number) =>
  `display/${tenantId}/${CATALOG}/commerce.catalog.variant/${variantRef(ordinal).resourceId}`;

const gtin = (ordinal: number) => {
  const body = `400${String(ordinal).padStart(9, '0')}`;
  const digits = Array.from(body, Number);
  const weighted = digits.reduce(
    (sum, digit, index) => sum + digit * ((digits.length - 1 - index) % 2 === 0 ? 3 : 1),
    0,
  );
  return `${body}${(10 - (weighted % 10)) % 10}`;
};
const sku = (prefix: string, ordinal: number) => `${prefix}-${String(ordinal).padStart(4, '0')}`;

const words = {
  'cs-CZ': { blue: 'modrá', closing: 'závěrečný', manual: 'návod', word: 'odolný' },
  'en-GB': { blue: 'blue', closing: 'closing', manual: 'manual', word: 'sturdy' },
} as const;
type Locale = keyof typeof words;

/** A trimmed text of exactly `length` characters that ends with `last`. */
const longText = (word: string, last: string, length: number) => {
  const body = `${word} `.repeat(Math.ceil(length / (word.length + 1)));
  return `${body
    .slice(0, length - last.length - 1)
    .trimEnd()
    .padEnd(length - last.length - 1, 'x')} ${last}`;
};
const manualText = (locale: Locale, ordinal: number) =>
  longText(words[locale].manual, `${words[locale].closing}${ordinal}`, 1500);
const description = (locale: Locale) => longText(words[locale].word, words[locale].closing, 4000);

const memberOf = (locale: Locale, ordinal: number) => ({
  axes: [
    {
      definitionRef: colorAxis,
      definitionRevision: 1,
      values: [{ uses: shown, value: { kind: TEXT, language: { kind: EXACT, locale }, text: words[locale].blue } }],
    },
    {
      definitionRef: sizeAxis,
      definitionRevision: 1,
      values: [{ uses: [MATCH], value: { kind: TEXT, language: { kind: 'NONLINGUISTIC' }, text: `vel${ordinal}` } }],
    },
  ],
  codes: [
    {
      _tag: 'CURRENT_SKU',
      comparisonKey: sku('SKU', ordinal),
      displayCode: sku('SKU', ordinal),
      sourceRevision: 2,
      target: { kind: VARIANT, variantRef: variantRef(ordinal) },
      uses: [LOOKUP, DISPLAY],
    },
    {
      _tag: 'HISTORICAL_SKU',
      comparisonKey: sku('OLD', ordinal),
      sourceRevision: 3,
      target: { kind: VARIANT, variantRef: variantRef(ordinal) },
      uses: [LOOKUP],
    },
    {
      _tag: 'HISTORICAL_SKU',
      comparisonKey: sku('ARCH', ordinal),
      sourceRevision: 4,
      target: { kind: VARIANT, variantRef: variantRef(ordinal) },
      uses: [LOOKUP],
    },
    {
      _tag: 'CONFIRMED_GTIN',
      digits: gtin(ordinal),
      sourceRevision: 5,
      target: { kind: VARIANT, variantRef: variantRef(ordinal) },
      uses: [LOOKUP, DISPLAY],
    },
  ],
  effectiveValues: [
    {
      definitionRef: manual,
      definitionRevision: 1,
      scope: 'B2C_GUEST_DISCOVERY',
      sourceLevel: VARIANT,
      sourceRevision: 6,
      uses: [MATCH, DISPLAY],
      value: { kind: TEXT, language: { kind: EXACT, locale }, text: manualText(locale, ordinal) },
    },
  ],
  identityUses: [DISPLAY],
  lifecycle: 'ACTIVE',
  packages: [],
  productRef,
  revision: 7,
  variantRef: variantRef(ordinal),
});

const label = (locale: Locale, text: string) => ({ locale, revision: 8, text, uses: shown });
const family = { digest: 'a'.repeat(64), state: PRESENT };
const rowOf = (locale: Locale) => ({
  _tag: 'CANDIDATE',
  brand: { brandRef, kind: 'ASSIGNED', label: label(locale, 'Woodcraft'), revision: 9, uses: shown },
  categories: {
    ancestors: Array.from({ length: DIRECT_CATEGORIES }, (_, ordinal) => ({
      ancestorRef: ancestorRef(ordinal),
      label: label(locale, `predek${ordinal}`),
      uses: shown,
      viaDirectCategories: [directRef(ordinal)],
    })),
    direct: Array.from({ length: DIRECT_CATEGORIES }, (_, ordinal) => ({
      categoryRef: directRef(ordinal),
      label: label(locale, `kategorie${ordinal}`),
      uses: shown,
    })),
  },
  description: { locale, revision: 1, text: description(locale), uses: ['MATCH'] },
  docDigest: 'b'.repeat(64),
  lifecycle: 'ACTIVE',
  locale,
  productRef,
  productValues: [],
  title: { locale, revision: 1, text: 'Stůl', uses: ['DISPLAY', 'MATCH'] },
  validUntil: { kind: 'UNBOUNDED' },
  variants: Array.from({ length: MEMBERS }, (_, ordinal) => memberOf(locale, ordinal)),
  vector: {
    attributes: family,
    brand: family,
    classification: family,
    codes: family,
    localized: { revision: 1, state: PRESENT },
    measurementUnits: { ...family, state: 'ESTABLISHED_EMPTY' },
    members: family,
    packages: { ...family, state: 'ESTABLISHED_EMPTY' },
    product: 1,
    publicFields: family,
  },
});

const fieldKeys = [
  { kind: 'PRODUCT_TITLE' },
  { kind: 'PRODUCT_DESCRIPTION' },
  { kind: 'BRAND_NAME' },
  { kind: 'CATEGORY_TITLE' },
  { kind: 'VARIANT_AXIS_VALUE' },
  { definitionRef: manual, kind: 'ATTRIBUTE' },
] as const;
const manualRole = discoveryFieldRole({ definitionRef: manual, kind: 'ATTRIBUTE' });
const lexicalScopeOf = (language: string) =>
  Schema.decodeUnknownSync(LexicalScopeSchema, { onExcessProperty: 'error' })({
    actualLanguage: language,
    consumer: 'commerce-search',
    storefrontId,
    tenantId,
  });
const profileOf = (language: string) =>
  Schema.decodeUnknownSync(CoreSearchStructuredProfileSchema, { onExcessProperty: 'error' })({
    analyzer: { kind: 'none' },
    exactTitle: true,
    formatVersion: 2,
    language,
    metrics: [],
    roles: fieldKeys.map((key) => ({ key: discoveryFieldRole(key), typo: false, weightClass: 'B' })),
  });
const bindingOf = (language: string) => {
  const lexicalScope = lexicalScopeOf(language);
  const profile = profileOf(language);
  return {
    fingerprint: coreSearchStructuredProfileFingerprint(profile),
    lexicalScope,
    profile,
    slicePin: coreSearchStableJson(lexicalScope),
  };
};
const buildId = Schema.decodeUnknownSync(GuestCoverageBuildIdSchema)(uuid(12, 0));
const coverage = {
  buildId,
  pageOrdinal: 0,
  receipt: Schema.decodeUnknownSync(GuestCoverageBuildResponseSchema, { onExcessProperty: 'error' })({
    buildId,
    includedProductRefs: [productRef],
    outcome: 'STAGED',
    pageOrdinal: 0,
    step: 'PAGE',
  }),
  step: 'PAGE',
} as const;
const build = (locale: Locale, row: DiscoveryDocumentInput['row'] = rowOf(locale)) =>
  buildDiscoveryDocument({
    binding: bindingOf(locale.slice(0, 2)),
    coverage,
    facetOptions: { attributes: [], axes: [], brand: true, categories: true, variantAxes: true },
    languageTag: locale,
    lexicalAttributeRefs: [manual],
    projectionVersion: '1',
    row,
  }).pipe(
    Effect.flatMap((document) =>
      document?.structured === undefined ? Effect.die('The heavy Product must project') : Effect.succeed(document),
    ),
  );

const scope = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: uuid(13, 0),
    authContextRef: 'unit:shop',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    correlationId: uuid(14, 0),
    legalEntityId: uuid(15, 0),
    principalId: uuid(16, 0),
    tenantId,
    trustedStorefrontId: storefrontId,
  },
  'a'.repeat(64),
  undefined,
  { appId: 'commerce-storefront-api', buildMarker: 'document-evidence-test', principalId: uuid(16, 0) },
);

/** Stages and activates `document` in an in-memory slice and returns its page reader. */
/** Relevance as a storefront orders a code read. */
const relevance = {
  adjustments: [],
  classWeights: { A: 1000, B: 400, C: 200, D: 100 },
  kind: 'relevance',
  priorities: ['exact_title', 'historical_code', 'direct', 'morphology', 'synonym', 'typo'],
} as const;

const serve = Effect.fnUntraced(function* serve(document: CoreSearchProjectionDocument) {
  const binding = bindingOf('cs');
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
  const { moduleId, projection, resourceType } = unit;
  const { topic, workerKey } = discoveryProjectionWorker;
  const registration: CoreSearchProjectionRegistration = {
    projectionKey: projection.projectionKey,
    sources: [{ moduleId, resourceType }],
    structured: { lexicalScope: () => binding.lexicalScope, profile: () => binding.profile },
    validateCoverage: () => Effect.void,
    workers: [{ producerModuleKey: moduleId, topic, workerKey }],
    writerModuleKey: projection.writerModuleKey,
  };
  const memory = yield* makeInMemoryCoreSearchStructuredSearch([registration]).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore([registration])),
  );
  const worker = attestOutboxWorkerHandlerContext({
    attemptNumber: 1,
    claimId: laneId,
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: projection.writerModuleKey,
    deliveryId: laneId,
    domainEventId: laneId,
    legalEntityScope: 'required',
    messageId: laneId,
    producerModuleKey: moduleId,
    tenantId,
    tenantSequenceNo: 1n,
    topic,
    workerKey,
  });
  const fence = { expectedActiveRevision: '0', expectedInvalidationRevision: '0' };
  const generation = { ...unit, generationKey: uuid(17, 0) };
  yield* memory.projectionStore.rebuildGeneration(
    { ...generation, ...fence, kind: 'begin', rebuildVersion: '1' },
    worker,
  );
  const staged = yield* memory.projectionStore.rebuildGeneration(
    { ...generation, documents: [document], kind: 'stage', page: 0 },
    worker,
  );
  yield* memory.projectionStore.rebuildGeneration(
    {
      ...generation,
      ...fence,
      coverage: { current: true },
      expectedDigest: staged.digest,
      expectedDocumentCount: staged.documentCount,
      kind: 'activate',
    },
    worker,
  );
  const base: CoreSearchStructuredPageRequestInput = {
    binding: 'document-evidence',
    counts: [],
    filters: [],
    include: { matchedMembers: 50, total: true },
    order: { kind: 'name' },
    pageSize: 10,
    profileFingerprint: binding.fingerprint,
    unit,
  };
  const lexical = (text: string): CoreSearchStructuredPageRequestInput => ({
    ...base,
    lexical: {
      query: text,
      request: {
        policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
        rules: [],
        scope: binding.lexicalScope,
        slots: [{ alternatives: [{ kind: 'token', text }], id: 'slot-0' }],
      },
    },
  });
  return {
    code: (probe: string, prefix = false) =>
      memory.structuredStore.queryPage(
        {
          ...base,
          codes: { compatibility: 'strict', prefix, probes: [probe] },
          order: prefix ? relevance : base.order,
        },
        scope,
      ),
    text: (text: string) => memory.structuredStore.queryPage(lexical(text), scope),
  };
});

/** Core's decision for one role of the first slot, over every qualifying occurrence of that role. */
const roleDecision = (hit: CoreSearchStructuredHit | undefined, role: string) => {
  const slot = hit?.slots?.[0];
  return slot?.occurrences?.[slot.roles.indexOf(role)];
};
const decoded = (decision: CoreSearchStructuredOccurrenceDecision | undefined) =>
  decision?.kind === 'unique'
    ? Option.getOrUndefined(decodeDiscoveryOccurrence(decision.occurrence, productRef))
    : undefined;

const decodedOf = (occurrence: CoreSearchStructuredOccurrence) =>
  Option.getOrUndefined(decodeDiscoveryOccurrence(occurrence, productRef));
/** The occurrence with another stored code target. */
const retarget = (occurrence: CoreSearchStructuredOccurrence, target: string): CoreSearchStructuredOccurrence =>
  occurrence.target.kind === 'code'
    ? { ...occurrence, target: { ...occurrence.target, code: { ...occurrence.target.code, target } } }
    : occurrence;
/** A stored code target as a fixture spells it, valid or not. */
interface TargetFixture {
  readonly contentRevision?: number;
  readonly definitionRef?: CatalogSearchRefIdentity;
  readonly kind: string;
  readonly roleRevision?: number;
  readonly variantRef?: CatalogSearchRefIdentity;
}
const targetLetters = new Map([
  ['PACKAGE_LEVEL', 'l'],
  ['PACKAGE_OPTION', 'o'],
  ['VARIANT', 'v'],
]);
/** A stored code target in the projection's grammar, spelled from a possibly invalid fixture. */
const envelope = (target: TargetFixture, display = true) =>
  [
    '1',
    targetLetters.get(target.kind) ?? target.kind,
    display ? '1' : '0',
    (target.variantRef ?? target.definitionRef)?.resourceId ?? '',
    ...[target.contentRevision, target.roleRevision].flatMap((revision) =>
      revision === undefined ? [] : [String(revision)],
    ),
  ].join('/');

describe('discovery document evidence', () => {
  it.effect.each(['cs-CZ', 'en-GB'] as const)(
    'projects a Product with 1,000 Variants and long %s texts without truncation',
    (locale) =>
      Effect.gen(function* lossless() {
        const document = yield* build(locale);
        const { structured } = document;
        const row = rowOf(locale);
        expect(document.metadata.some(({ key }) => key.includes('match-sources'))).toBe(false);
        expect(structured?.members.length).toBe(MEMBERS);
        expect(structured?.codes.length).toBe(4 * MEMBERS);
        expect(structured?.codes.every(({ source }) => source?.grants.match === true)).toBe(true);
        // Title, description, brand and the 80 category labels: more than 64 values on the Product level.
        expect(structured?.fields.length).toBe(3 + 2 * DIRECT_CATEGORIES);
        expect(structured?.fields.find(({ role }) => role === 'd')?.text).toBe(row.description.text);
        expect(row.description.text.length).toBe(4000);
        expect(structured?.facets.find(({ facet }) => facet === facetKeyOf({ kind: 'category' }))?.values.length).toBe(
          2 * DIRECT_CATEGORIES,
        );
        // Every member keeps every value whole, each with the source of its own Catalog fact.
        expect(
          structured?.members.every(
            (member, ordinal) =>
              member.key === memberKey(ordinal) &&
              coreSearchStableJson(member.fields.map(({ text }) => text)) ===
                coreSearchStableJson([words[locale].blue, `vel${ordinal}`, manualText(locale, ordinal)]) &&
              member.fields.every(({ source }) => source?.locus === memberKey(ordinal)),
          ),
        ).toBe(true);
        expect(structured?.members[999]?.fields.map(({ source }) => source)).toEqual([
          {
            fact: `VARIANT_AXIS_VALUE/commerce.catalog.variant/${variantRef(999).resourceId}/${colorAxis.resourceId}`,
            grants: { display: true, match: true },
            locale,
            locus: memberKey(999),
            revision: '7',
          },
          {
            fact: `VARIANT_AXIS_VALUE/commerce.catalog.variant/${variantRef(999).resourceId}/${sizeAxis.resourceId}`,
            grants: { display: false, match: true },
            locus: memberKey(999),
            revision: '7',
          },
          {
            fact: `ATTRIBUTE/commerce.catalog.variant/${variantRef(999).resourceId}/${manual.resourceId}`,
            grants: { display: true, match: true },
            locale,
            locus: memberKey(999),
            revision: '6',
          },
        ]);
      }),
  );

  it.effect(
    'decides evidence over every occurrence of the served document',
    () =>
      Effect.gen(function* evidence() {
        const document = yield* build('cs-CZ');
        const read = yield* serve(document);
        const shared = yield* read.text(words['cs-CZ'].blue);
        const [sharedHit] = shared.hits;
        // 1,000 Variants each say "modrá" from their own axis fact: the page lists 50, evidence witnesses all.
        expect(sharedHit?.matchedMembers.length).toBe(50);
        expect(roleDecision(sharedHit, 'v')).toStrictEqual({
          kind: 'ambiguous',
          occurrences: Array.from({ length: MEMBERS }, (_, index) =>
            expect.objectContaining({ locus: memberKey(index) }),
          ),
        });

        const size = yield* read.text('vel999');
        expect(size.hits[0]?.matchedMembers).toEqual([memberKey(999)]);
        expect(decoded(roleDecision(size.hits[0], 'v'))).toStrictEqual({
          definitionRef: sizeAxis,
          display: false,
          field: { kind: 'VARIANT_AXIS_VALUE' },
          kind: 'text',
          member: { display: true, key: memberKey(999), ref: variantRef(999) },
          ownerRef: variantRef(999),
          revision: 7,
          role: 'v',
        });

        // The last word of the last Variant's long attribute text and of the 4,000-character description.
        const lastManual = yield* read.text(`${words['cs-CZ'].closing}999`);
        expect(decoded(roleDecision(lastManual.hits[0], manualRole))).toMatchObject({
          definitionRef: manual,
          display: true,
          field: { definitionRef: manual, kind: 'ATTRIBUTE' },
          locale: 'cs-CZ',
          ownerRef: variantRef(999),
          revision: 6,
        });
        const closing = yield* read.text(words['cs-CZ'].closing);
        expect(decoded(roleDecision(closing.hits[0], 'd'))).toStrictEqual({
          display: false,
          field: { kind: 'PRODUCT_DESCRIPTION' },
          kind: 'text',
          locale: 'cs-CZ',
          ownerRef: productRef,
          revision: 1,
          role: 'd',
        });

        const category = yield* read.text('predek39');
        expect(decoded(roleDecision(category.hits[0], 'c'))).toMatchObject({
          display: true,
          field: { kind: 'CATEGORY_TITLE' },
          ownerRef: ancestorRef(39),
          revision: 8,
        });
      }),
    { timeout: 30_000 },
  );

  it.effect(
    'decides code evidence over the occurrences of the probed codes',
    () =>
      Effect.gen(function* codeEvidence() {
        const read = yield* serve(yield* build('cs-CZ'));
        const code = yield* read.code(sku('ARCH', 500));
        expect(code.hits[0]?.codeMatches).toEqual([
          { kind: 'sku', member: memberKey(500), state: 'historical', target: expect.any(String) },
        ]);
        const historical = {
          attributedRef: variantRef(500),
          code: 'HISTORICAL_SKU',
          member: { display: true, key: memberKey(500), ref: variantRef(500) },
          target: { kind: VARIANT, variantRef: variantRef(500) },
          targetDisplay: true,
        };
        expect(decoded(code.hits[0]?.codeOccurrence)).toStrictEqual({
          ...historical,
          display: false,
          kind: 'code',
          reasonEligible: false,
          revision: 4,
        });
        const [match] = code.hits[0]?.codeMatches ?? [];
        expect(
          match === undefined ? undefined : Option.getOrUndefined(decodeDiscoveryCodeMatch(match, productRef)),
        ).toStrictEqual(historical);
        const current = yield* read.code(gtin(0));
        expect(decoded(current.hits[0]?.codeOccurrence)).toMatchObject({ code: 'CONFIRMED_GTIN', display: true });
      }),
    { timeout: 30_000 },
  );

  it.effect(
    'finds a SKU and a GTIN by their prefix as one code whose occurrence and evidence are unique',
    () =>
      Effect.gen(function* codePrefixEvidence() {
        const member = memberOf('cs-CZ', 0);
        // The member's SKU and GTIN with their own MATCH grant, so each is a witness when found.
        const matched = {
          ...member,
          codes: member.codes.map((code) =>
            Predicate.isTagged(code, 'HISTORICAL_SKU') ? code : { ...code, uses: [LOOKUP, MATCH, DISPLAY] },
          ),
        };
        const read = yield* serve(yield* build('cs-CZ', { ...rowOf('cs-CZ'), variants: [matched] }));
        // The SKU typed up to its dash in another case, and a GTIN by its leading digits.
        for (const [probe, kind, code] of [
          ['sku-', 'sku', 'CURRENT_SKU'],
          [gtin(0).slice(0, 6), 'gtin', 'CONFIRMED_GTIN'],
        ] as const) {
          const [hit, other] = (yield* read.code(probe, true)).hits;
          expect([hit?.codePrefix, hit?.protected, hit?.tier, other]).toStrictEqual([
            true,
            false,
            undefined,
            undefined,
          ]);
          expect(hit?.codeMatches.map((match) => [match.kind, match.state])).toStrictEqual([[kind, 'current']]);
          expect(decoded(hit?.codeOccurrence)).toMatchObject({
            code,
            display: true,
            kind: 'code',
            reasonEligible: true,
          });
          const [witness] = (hit === undefined ? [] : structuredHitObservations(hit)).flatMap((observation) =>
            Option.isSome(observation) ? [observation.value.witness] : [],
          );
          // A prefix is its own evidence: never the current exact code that would protect the hit.
          expect(
            hit === undefined || witness === undefined ? undefined : structuredMatchEvidence(hit, witness, []),
          ).toMatchObject({ codeKind: kind, kind: 'code-prefix' });
        }
        // Without prefix lookup the same probes find nothing.
        expect((yield* read.code('sku-')).hits).toStrictEqual([]);
      }),
    { timeout: 30_000 },
  );

  it.effect('tells two controlled values of one axis apart and keeps one fact one reason', () =>
    Effect.gen(function* controlledEvidence() {
      const azure = (ordinal: number) => ({
        uses: [MATCH, DISPLAY],
        value: {
          kind: 'CONTROLLED',
          label: { locale: 'cs-CZ', revision: 2, text: 'azurová', uses: [MATCH, DISPLAY] },
          revision: 1,
          valueRef: ref('controlled-attribute-value', ordinal, 7),
        },
      });
      const withAxisValues = (values: readonly object[]) =>
        build('cs-CZ', {
          ...rowOf('cs-CZ'),
          variants: [{ ...memberOf('cs-CZ', 0), axes: [{ definitionRef: colorAxis, definitionRevision: 1, values }] }],
        });
      const distinct = yield* serve(yield* withAxisValues([azure(1), azure(2)]));
      // Two controlled values on the same Variant and axis are two reasons, not one assignment.
      expect(roleDecision((yield* distinct.text('azurová')).hits[0], 'v')).toStrictEqual({
        kind: 'ambiguous',
        occurrences: [
          expect.objectContaining({ locus: memberKey(0) }),
          expect.objectContaining({ locus: memberKey(0) }),
        ],
      });
      const repeated = yield* serve(yield* withAxisValues([azure(1), azure(1)]));
      const [repeatedHit] = (yield* repeated.text('azurová')).hits;
      expect(roleDecision(repeatedHit, 'v')?.kind).toBe('unique');
      expect(decoded(roleDecision(repeatedHit, 'v'))).toStrictEqual({
        controlled: { labelRevision: 2, valueRef: ref('controlled-attribute-value', 1, 7), valueRevision: 1 },
        definitionRef: colorAxis,
        display: true,
        field: { kind: 'VARIANT_AXIS_VALUE' },
        kind: 'text',
        locale: 'cs-CZ',
        member: { display: true, key: memberKey(0), ref: variantRef(0) },
        ownerRef: variantRef(0),
        revision: 7,
        role: 'v',
      });
    }),
  );

  it.effect('makes a found code a reason only with its own MATCH, never an identity grant', () =>
    Effect.gen(function* codeReason() {
      const internalKey = memberKey(0).replace('display/', 'internal/');
      const target = { kind: VARIANT, variantRef: variantRef(0) };
      const probeWith = Effect.fnUntraced(function* probeWith(uses: readonly string[]) {
        const code = {
          _tag: 'CURRENT_SKU',
          comparisonKey: 'GRANT-1',
          displayCode: 'GRANT-1',
          sourceRevision: 2,
          target,
          uses,
        };
        const member = { ...memberOf('cs-CZ', 0), codes: [code], identityUses: [MATCH] };
        const read = yield* serve(yield* build('cs-CZ', { ...rowOf('cs-CZ'), variants: [member] }));
        return (yield* read.code('GRANT-1')).hits;
      });
      const lookup = yield* probeWith([LOOKUP, DISPLAY]);
      const matched = yield* probeWith([LOOKUP, MATCH, DISPLAY]);
      const binding = {
        attributedRef: variantRef(0),
        code: 'CURRENT_SKU',
        member: { display: false, key: internalKey, ref: variantRef(0) },
        target,
        targetDisplay: false,
      };
      const occurrence = { ...binding, display: true, kind: 'code', revision: 2 };
      // Both are exact hits; only the code's own MATCH makes it a reason, and neither shows the Variant.
      expect(lookup.length).toBe(1);
      expect(matched.length).toBe(1);
      expect(decoded(lookup[0]?.codeOccurrence)).toStrictEqual({ ...occurrence, reasonEligible: false });
      expect(decoded(matched[0]?.codeOccurrence)).toStrictEqual({ ...occurrence, reasonEligible: true });
      const [match] = matched[0]?.codeMatches ?? [];
      expect(
        match === undefined ? undefined : Option.getOrUndefined(decodeDiscoveryCodeMatch(match, productRef)),
      ).toStrictEqual(binding);
    }),
  );

  it.effect('decodes only the code target envelope the projection writes', () =>
    Effect.gen(function* codeTargets() {
      const optionRef = ref('package-definition', 1, 8);
      const levelRef = ref('package-definition', 2, 8);
      const optionTarget = { contentRevision: 3, definitionRef: optionRef, kind: 'PACKAGE_OPTION', roleRevision: 4 };
      const levelTarget = { contentRevision: 5, definitionRef: levelRef, kind: 'PACKAGE_LEVEL' };
      const variantTarget = { kind: VARIANT, variantRef: variantRef(0) };
      const member = {
        ...memberOf('cs-CZ', 0),
        codes: [
          {
            _tag: 'CURRENT_SKU',
            comparisonKey: 'PACK-A',
            displayCode: 'PACK-A',
            sourceRevision: 2,
            target: optionTarget,
            uses: [LOOKUP, MATCH, DISPLAY],
          },
          { _tag: 'CONFIRMED_GTIN', digits: gtin(1), sourceRevision: 3, target: levelTarget, uses: [LOOKUP] },
          { _tag: 'CURRENT_SKU', comparisonKey: 'VAR-A', sourceRevision: 2, target: variantTarget, uses: [LOOKUP] },
        ],
        packages: [
          { contentRevision: 3, definitionRef: optionRef, role: 'SELECTABLE_OPTION', roleRevision: 4, uses: [DISPLAY] },
          { contentRevision: 5, definitionRef: levelRef, role: 'PACKAGE_LEVEL', uses: [DISPLAY] },
        ],
      };
      const row = rowOf('cs-CZ');
      const read = yield* serve(
        yield* build('cs-CZ', { ...row, variants: [member], vector: { ...row.vector, packages: family } }),
      );
      const occurrenceOf = Effect.fnUntraced(function* occurrenceOf(probe: string) {
        const decision = (yield* read.code(probe)).hits[0]?.codeOccurrence;
        return decision?.kind === 'unique' ? decision.occurrence : yield* Effect.die(`No unique ${probe} occurrence`);
      });
      const option = yield* occurrenceOf('PACK-A');
      const level = yield* occurrenceOf(gtin(1));
      const variant = yield* occurrenceOf('VAR-A');
      expect(decodedOf(option)).toStrictEqual({
        attributedRef: optionRef,
        code: 'CURRENT_SKU',
        display: true,
        kind: 'code',
        member: { display: true, key: memberKey(0), ref: variantRef(0) },
        reasonEligible: true,
        revision: 2,
        target: optionTarget,
        targetDisplay: true,
      });
      expect(decodedOf(level)).toMatchObject({ attributedRef: levelRef, code: 'CONFIRMED_GTIN', target: levelTarget });
      expect(decodedOf(variant)).toMatchObject({ attributedRef: variantRef(0), target: variantTarget });

      const { roleRevision: _roleRevision, ...optionWithoutRole } = optionTarget;
      const rejected: readonly CoreSearchStructuredOccurrence[] = [
        // The fact names package A, the target package B, and the other way round.
        { ...option, fact: `CURRENT_SKU/commerce.catalog.package-definition/${levelRef.resourceId}/1` },
        retarget(option, envelope({ ...optionTarget, definitionRef: levelRef })),
        // A target kind the code tag cannot have.
        retarget(option, envelope({ contentRevision: 3, definitionRef: optionRef, kind: 'PACKAGE_LEVEL' })),
        retarget(level, envelope({ ...levelTarget, kind: 'PACKAGE_OPTION', roleRevision: 4 })),
        // Another Variant than the member it is recorded on, or a member display that disagrees.
        retarget(variant, envelope({ kind: VARIANT, variantRef: variantRef(1) })),
        { ...variant, locus: memberKey(1) },
        retarget(variant, envelope(variantTarget, false)),
        // Non-canonical spellings, another grammar, excess or missing parts, the retired JSON envelope.
        retarget(option, envelope(optionTarget).replace('-4000-', '-4A00-')),
        retarget(option, envelope({ ...optionTarget, contentRevision: 2_147_483_648 })),
        retarget(option, envelope(optionTarget).replace(/^1\//u, '2/')),
        retarget(option, envelope(optionTarget).replace(/^1\/o\/1/u, '1/o/2')),
        retarget(option, envelope(optionTarget).replace(/\/(?<revision>\d+)$/u, '/0$<revision>')),
        retarget(option, `${envelope(optionTarget)}/1`),
        retarget(option, envelope(optionWithoutRole)),
        retarget(option, coreSearchStableJson({ display: true, target: optionTarget })),
        retarget(option, '{"display":true'),
        retarget(option, envelope({ kind: 'PACKAGE_OPTION' })),
        // A reason bit and a revision the projection never writes.
        { ...option, fact: `CURRENT_SKU/commerce.catalog.package-definition/${optionRef.resourceId}/2` },
        { ...option, fact: `CURRENT_SKU/commerce.catalog.package-definition/${optionRef.resourceId}` },
        { ...option, revision: '02' },
      ];
      expect(rejected.filter((occurrence) => decodedOf(occurrence) !== undefined)).toEqual([]);
    }),
  );
  it.effect('projects and finds a SKU of the longest comparison key Catalog admits', () =>
    Effect.gen(function* longestSku() {
      // 240 code points, 360 UTF-16 code units: Catalog's whole normalized SKU domain.
      const key = `${'Ж'.repeat(120)}${'𐐀'.repeat(120)}`;
      expect([key.length, key.match(/[\s\S]/gu)?.length]).toEqual([360, 240]);
      const target = { kind: VARIANT, variantRef: variantRef(0) };
      const code = {
        _tag: 'CURRENT_SKU',
        comparisonKey: key,
        displayCode: key,
        sourceRevision: 2,
        target,
        uses: [LOOKUP, MATCH, DISPLAY],
      };
      const member = { ...memberOf('cs-CZ', 0), codes: [code] };
      const document = yield* build('cs-CZ', { ...rowOf('cs-CZ'), variants: [member] });
      expect(document.structured?.codes.map(({ value }) => value)).toEqual([key]);
      const [hit] = (yield* (yield* serve(document)).code(key)).hits;
      expect(hit?.codeMatches).toEqual([
        { kind: 'sku', member: memberKey(0), state: 'current', target: expect.any(String) },
      ]);
      expect(decoded(hit?.codeOccurrence)).toMatchObject({ code: 'CURRENT_SKU', display: true, reasonEligible: true });
    }),
  );

  it.effect('states every DISPLAY direct category Catalog admits under the digest of its classification', () =>
    Effect.gen(function* directCategories() {
      const classification = { digest: 'd'.repeat(64), state: PRESENT };
      const direct = Array.from({ length: 4096 }, (_, ordinal) => ({
        categoryRef: directRef(ordinal),
        uses: ordinal % 7 === 0 ? [MATCH] : [DISPLAY],
      }));
      const shownIds = direct.flatMap(({ categoryRef, uses }) =>
        uses.includes(DISPLAY) ? [categoryRef.resourceId] : [],
      );
      const row = rowOf('cs-CZ');
      const classified = (entries: typeof direct) => ({
        ...row,
        categories: { ancestors: [], direct: entries },
        variants: [memberOf('cs-CZ', 0)],
        vector: { ...row.vector, classification },
      });
      const document = yield* build('cs-CZ', classified(direct));
      expect(shownIds.length).toBeGreaterThan(2450);
      expect(decodeDiscoveryDirectCategoryIds(document)).toEqual(shownIds);
      // Read back from the served hit, the ids survive storage whole and in order.
      const [hit] = (yield* (yield* serve(document)).text(words['cs-CZ'].word)).hits;
      expect(hit === undefined ? undefined : decodeDiscoveryDirectCategoryIds(hit.document)).toEqual(shownIds);
      // A tenant-wide revision in place of the digest is no proof.
      const counted = {
        ...document,
        metadata: document.metadata.map((field) =>
          field.kind === 'string' && field.key === 'commerce.classification.v3.digest'
            ? { ...field, value: 'assignments:2;hierarchy:3' }
            : field,
        ),
      };
      expect(decodeDiscoveryDirectCategoryIds(counted)).toBeUndefined();

      // No DISPLAY direct assignment is a proven empty set, distinct from no proof.
      const hidden = yield* build('cs-CZ', classified(direct.map((entry) => ({ ...entry, uses: [MATCH] }))));
      expect(decodeDiscoveryDirectCategoryIds(hidden)).toEqual([]);
      const ids = document.metadata.filter(({ key }) => key.startsWith('commerce.classification.v3.direct.'));
      expect(decodeDiscoveryDirectCategoryIds({ ...hidden, metadata: [] })).toBeUndefined();

      // Only the exact packing of whole canonical ids is evidence.
      const tampered = (change: (texts: readonly string[], ordinal: number) => readonly string[]) => ({
        ...document,
        metadata: document.metadata.map((field, ordinal) =>
          field.kind === 'strings' ? { ...field, value: change(field.value, ordinal) } : field,
        ),
      });
      const [first = ''] = ids.flatMap((field) => (field.kind === 'strings' ? field.value : []));
      const rejected = [
        { ...document, metadata: document.metadata.filter((field) => field !== ids[1]) },
        tampered((texts, ordinal) =>
          ordinal === 1 ? [first.slice(0, 36), first.slice(36), ...texts.slice(1)] : texts,
        ),
        tampered((texts, ordinal) => (ordinal === 1 ? [first.slice(0, -1), ...texts.slice(1)] : texts)),
        tampered((texts, ordinal) => (ordinal === 1 ? [first.replace('0', 'A'), ...texts.slice(1)] : texts)),
        tampered((texts, ordinal) => (ordinal === 1 ? [`${first.slice(0, 36)}${first}`, ...texts.slice(2)] : texts)),
        tampered((texts) => [...texts, '']),
      ];
      expect(rejected.map((candidate) => decodeDiscoveryDirectCategoryIds(candidate) === undefined)).toEqual(
        rejected.map(() => true),
      );
    }),
  );
});
