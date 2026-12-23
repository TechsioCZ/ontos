import { describe, expect, it } from 'effect-rstest';
import { Result, Schema } from 'effect';

import {
  BusinessDefaultsSchema,
  ConfigurationScopeSchema,
  ConfigurationTargetSchema,
  FacetSelectionSchema,
  FacetSelectionsSchema,
  FieldKeySchema,
  FieldOptionsPatchSchema,
  FieldOptionsSchema,
  LanguageSearchOptionsPatchSchema,
  OptionsSectionSchema,
  SearchGroupSchema,
  SearchOptionsPatchSchema,
  SearchOptionsSchema,
  facetSelectionKeyText,
  fieldKeyText,
  optionsLayerKey,
} from '../../shared/configuration/policy.ts';
import {
  BUSINESS_DEFAULTS_VERSION,
  discoveryDefaultsV1,
  discoveryDefaultsV2,
} from '../../src/configuration/policy/defaults.ts';
import { lexicalTierOrder } from '../../src/configuration/policy/schema.ts';

const strict = { onExcessProperty: 'error' } as const;
const tenantId = '11111111-1111-4111-8111-111111111111';
const storefrontAppId = 'kitchen-shop';
const otherStorefrontAppId = 'garden-shop';
const definition = (resourceId: string) =>
  ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.attribute-definition',
    tenantId,
  }) as const;
const colourRef = definition('44444444-4444-4444-8444-444444444444');
const materialRef = definition('55555555-5555-4555-8555-555555555555');
const lowercaseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const lowercaseRef = definition(lowercaseId);
const uppercaseRef = definition(lowercaseId.toUpperCase());
interface DefinitionSpelling {
  readonly resourceId: string;
  readonly tenantId: string;
}
const attributeFieldOf = (definitionRef: DefinitionSpelling, enabled: boolean) => ({
  enabled,
  key: { definitionRef, kind: 'ATTRIBUTE' },
  typo: false,
  weightClass: 'C',
});
const attributeFacetOf = (definitionRef: DefinitionSpelling, enabled: boolean, order: number) => ({
  enabled,
  key: { definitionRef, kind: 'DESCRIPTIVE_ATTRIBUTE' },
  order,
});

const ok = (result: Result.Result<unknown, unknown>): boolean => Result.isSuccess(result);
const decodeBusinessDefaults = Schema.decodeUnknownResult(BusinessDefaultsSchema, strict);
const decodeConfigurationScope = Schema.decodeUnknownResult(ConfigurationScopeSchema, strict);
const decodeConfigurationTarget = Schema.decodeUnknownResult(ConfigurationTargetSchema, strict);
const decodeFacetSelection = Schema.decodeUnknownResult(FacetSelectionSchema, strict);
const decodeFacetSelections = Schema.decodeUnknownResult(FacetSelectionsSchema, strict);
const decodeFieldKey = Schema.decodeUnknownResult(FieldKeySchema, strict);
const decodeFieldOptionsPatch = Schema.decodeUnknownResult(FieldOptionsPatchSchema, strict);
const decodeLanguageSearchOptionsPatch = Schema.decodeUnknownResult(LanguageSearchOptionsPatchSchema, strict);
const decodeOptionsSection = Schema.decodeUnknownResult(OptionsSectionSchema, strict);
const decodeSearchGroup = Schema.decodeUnknownResult(SearchGroupSchema, strict);
const decodeSearchOptions = Schema.decodeUnknownResult(SearchOptionsSchema, strict);
const decodeSearchOptionsPatch = Schema.decodeUnknownResult(SearchOptionsPatchSchema, strict);
const { options } = discoveryDefaultsV1;
const printable = /^[\u0020-\u007E]+$/u;
const localeLayer = (languageTag: string) => ({
  layers: [{ kind: 'TENANT_LOCALE', languageTag, options: {} }],
  schemaVersion: 1,
});
const facetOrder = (selections: typeof options.facetSelections): readonly string[] =>
  selections.toSorted((left, right) => left.order - right.order).map(({ key }) => key.kind);
const enabledFacets = (selections: typeof options.facetSelections): readonly string[] =>
  selections.flatMap(({ enabled, key }) => (enabled ? [key.kind] : [])).toSorted();

describe('Commerce Search business defaults v1', () => {
  it('rejects a defaults pin that PostgreSQL cannot store', () => {
    expect(ok(decodeBusinessDefaults({ ...discoveryDefaultsV1, version: 'v1\u0000' }))).toBe(false);
    expect(ok(decodeBusinessDefaults({ ...discoveryDefaultsV1, version: 'v1\uD800' }))).toBe(false);
  });

  it('is a complete, valid option set pinned to its own version', () => {
    expect(ok(decodeBusinessDefaults(discoveryDefaultsV1))).toBe(true);
    expect(discoveryDefaultsV1.version).toBe(BUSINESS_DEFAULTS_VERSION);
    expect(discoveryDefaultsV1.schemaVersion).toBe(1);
  });

  it('turns Products, Categories and Content on, in that order', () => {
    expect(options.fullSearch).toStrictEqual({ categories: true, content: true, products: true });
    expect(options.groupOrder).toStrictEqual(['PRODUCTS', 'CATEGORIES', 'CONTENT']);
    expect(options.groupOrder.every((group) => ok(decodeSearchGroup(group)))).toBe(true);
    expect(ok(decodeSearchGroup('STAFF'))).toBe(false);
  });

  it('gives every group a position in the group order', () => {
    expect(ok(decodeSearchOptionsPatch({ groupOrder: ['CONTENT', 'PRODUCTS', 'CATEGORIES'] }))).toBe(true);
    expect(ok(decodeSearchOptions({ ...options, groupOrder: [] }))).toBe(false);
    expect(ok(decodeSearchOptions({ ...options, groupOrder: ['CATEGORIES', 'CONTENT'] }))).toBe(false);
    expect(ok(decodeSearchOptionsPatch({ groupOrder: ['CATEGORIES', 'CONTENT'] }))).toBe(false);
    expect(ok(decodeSearchOptionsPatch({ groupOrder: ['PRODUCTS', 'PRODUCTS', 'CONTENT'] }))).toBe(false);
  });

  it('never lets Products be switched off in Full Search', () => {
    expect(ok(decodeSearchOptions({ ...options, fullSearch: { ...options.fullSearch, products: false } }))).toBe(false);
    expect(ok(decodeSearchOptionsPatch({ fullSearch: { products: false } }))).toBe(false);
    expect(ok(decodeSearchOptionsPatch({ fullSearch: { content: false } }))).toBe(true);
  });

  it('turns suggestions on with limits 5/2/2', () => {
    expect(options.autocompleteEnabled).toBe(true);
    expect(options.autocompleteLimits).toStrictEqual({ categories: 2, content: 2, products: 5 });
  });

  it('defaults to STRICT_COMPATIBILITY with MATCHING_SELECTIONS as two independent settings', () => {
    expect(options.variantPolicy).toBe('STRICT_COMPATIBILITY');
    expect(options.priceAvailabilityPolicy).toBe('MATCHING_SELECTIONS');
    expect(ok(decodeSearchOptionsPatch({ variantPolicy: 'BROAD_PRODUCT' }))).toBe(true);
    expect(ok(decodeSearchOptionsPatch({ priceAvailabilityPolicy: 'PRODUCT_LEVEL' }))).toBe(true);
    expect(ok(decodeSearchOptionsPatch({ variantPolicy: 'PRODUCT_LEVEL' }))).toBe(false);
  });

  it('keeps semanticEnabled separate from membershipMode', () => {
    expect(options.semanticEnabled).toBe(false);
    expect(options.membershipMode).toBe('EXPAND');
    expect(ok(decodeSearchOptionsPatch({ semanticEnabled: true }))).toBe(true);
    expect(ok(decodeSearchOptionsPatch({ membershipMode: 'RANK_ONLY' }))).toBe(true);
    expect(ok(decodeSearchOptionsPatch({ membershipMode: false }))).toBe(false);
    expect(ok(decodeSearchOptions({ ...options, membershipMode: 'RANK_ONLY', semanticEnabled: false }))).toBe(true);
  });

  it('orders by relevance with lexical tiers first and searches the public fields only', () => {
    expect(options.defaultSort).toBe('RELEVANCE');
    expect(options.allowedSorts).toContain(options.defaultSort);
    expect(options.tierOrder).toStrictEqual([
      'exact_title',
      'direct',
      'morphology',
      'synonym',
      'typo',
      'historical_code',
      'semantic_only',
    ]);
    expect(options.fields.map(({ key }) => key.kind)).toStrictEqual([
      'PRODUCT_TITLE',
      'BRAND_NAME',
      'VARIANT_AXIS_VALUE',
      'CATEGORY_TITLE',
      'PRODUCT_DESCRIPTION',
      'CATEGORY_DESCRIPTION',
      'CONTENT_TITLE',
      'CONTENT_TEXT',
    ]);
    expect(ok(decodeBusinessDefaults(discoveryDefaultsV2))).toBe(true);
    expect(
      discoveryDefaultsV2.options.fields.filter(({ enabled }) => !enabled).map(({ key }) => key.kind),
    ).toStrictEqual(['CATEGORY_DESCRIPTION']);
    expect(options.fields.filter(({ enabled }) => !enabled).map(({ key }) => key.kind)).toStrictEqual([
      'CATEGORY_DESCRIPTION',
      'CONTENT_TEXT',
    ]);
  });

  it('offers Category, Brand and Variant Axis facets, in that order, and no attribute facet', () => {
    expect(facetOrder(options.facetSelections)).toStrictEqual([
      'CATEGORY',
      'BRAND',
      'VARIANT_AXES',
      'PRICE',
      'AVAILABILITY',
    ]);
    expect(enabledFacets(options.facetSelections)).toStrictEqual(['BRAND', 'CATEGORY', 'VARIANT_AXES']);
  });

  it('requires a default sort that is one of the allowed sorts', () => {
    expect(ok(decodeSearchOptions({ ...options, allowedSorts: [] }))).toBe(false);
    expect(ok(decodeSearchOptions({ ...options, allowedSorts: ['RELEVANCE'], defaultSort: 'PRICE_ASC' }))).toBe(false);
    expect(ok(decodeSearchOptions({ ...options, allowedSorts: ['TITLE_ASC'], defaultSort: 'TITLE_ASC' }))).toBe(true);
    expect(ok(decodeSearchOptionsPatch({ defaultSort: 'PRICE_ASC' }))).toBe(true);
  });
});

describe('Commerce Search option layers', () => {
  it('distinguishes an absent value from false and 0', () => {
    const decode = Schema.decodeUnknownSync(SearchOptionsPatchSchema, strict);
    const inherited = decode({});
    const explicit = decode({
      autocompleteEnabled: false,
      autocompleteLimits: { categories: 0 },
      facetSelections: [],
      typoBudgets: {},
    });

    expect(Object.keys(inherited)).toStrictEqual([]);
    expect('autocompleteEnabled' in inherited).toBe(false);
    expect(explicit.autocompleteEnabled).toBe(false);
    expect(explicit.autocompleteLimits).toStrictEqual({ categories: 0 });
    expect('products' in (explicit.autocompleteLimits ?? {})).toBe(false);
    expect(explicit.facetSelections).toStrictEqual([]);
    expect(explicit.typoBudgets).toStrictEqual({});
    expect(ok(decodeSearchOptionsPatch({ autocompleteLimits: { categories: -1 } }))).toBe(false);
    expect(ok(decodeSearchOptions({}))).toBe(false);
  });

  it('patches one field without restating its other options', () => {
    const title = { key: { kind: 'PRODUCT_TITLE' } } as const;

    expect(ok(decodeFieldOptionsPatch({ ...title, enabled: false }))).toBe(true);
    expect(ok(decodeFieldOptionsPatch({ ...title, weightClass: 'E' }))).toBe(false);
    expect(ok(decodeSearchOptionsPatch({ fields: [{ ...title, typo: false }, title] }))).toBe(false);
    expect(ok(decodeSearchOptions({ ...options, fields: [...options.fields, options.fields[0]] }))).toBe(false);
  });

  it('overrides Category description and Content title and text independently', () => {
    const fieldOf = (kind: string) => options.fields.find(({ key }) => key.kind === kind);

    expect(fieldOf('CATEGORY_DESCRIPTION')?.enabled).toBe(false);
    expect(fieldOf('CATEGORY_TITLE')?.enabled).toBe(true);
    expect(fieldOf('CONTENT_TITLE')?.weightClass).toBe('A');
    expect(fieldOf('CONTENT_TEXT')?.weightClass).toBe('D');
    expect(ok(decodeSearchOptionsPatch({ fields: [{ enabled: false, key: { kind: 'CATEGORY_DESCRIPTION' } }] }))).toBe(
      true,
    );
    expect(
      ok(
        decodeSearchOptionsPatch({
          fields: [
            { key: { kind: 'CONTENT_TITLE' }, weightClass: 'B' },
            { key: { kind: 'CONTENT_TEXT' }, weightClass: 'C' },
          ],
        }),
      ),
    ).toBe(true);
    expect(new Set(options.fields.map(({ key }) => fieldKeyText(key))).size).toBe(options.fields.length);
    expect(ok(decodeFieldKey({ kind: 'CONTENT_DRAFT' }))).toBe(false);
    expect(ok(decodeFieldOptionsPatch({ eligible: true, key: { kind: 'CONTENT_TEXT' } }))).toBe(false);
  });

  it('decodes sparse storefront overrides of tenant definition-backed fields and facets', () => {
    const field = attributeFieldOf(colourRef, true);
    const facet = attributeFacetOf(colourRef, true, 6);
    const fieldPatch = { key: field.key, typo: false };
    const facetPatch = { enabled: false, key: facet.key };
    const storefrontOptions = { facetSelections: [facetPatch], fields: [fieldPatch] };
    const decode = Schema.decodeUnknownSync(OptionsSectionSchema, strict);
    const section = decode({
      layers: [
        { kind: 'TENANT', options: { facetSelections: [facet], fields: [field] } },
        { kind: 'STOREFRONT', options: storefrontOptions, storefrontAppId },
      ],
      schemaVersion: 1,
    });

    expect(section.layers[1]?.options).toStrictEqual(storefrontOptions);
    expect(ok(Schema.decodeUnknownResult(FieldOptionsSchema, strict)(fieldPatch))).toBe(false);
    expect(ok(decodeFacetSelection(facetPatch))).toBe(false);
    expect(ok(decodeSearchOptionsPatch({ facetSelections: [{ key: facet.key, order: 0 }] }))).toBe(true);
    expect(ok(decodeSearchOptionsPatch({ fields: [fieldPatch, { enabled: false, key: field.key }] }))).toBe(false);
  });

  it('keeps every fixed field in the effective options, disabled rather than absent', () => {
    const withoutTitle = options.fields.filter(({ key }) => key.kind !== 'PRODUCT_TITLE');
    const titleDisabled = options.fields.map((field) =>
      field.key.kind === 'PRODUCT_TITLE' ? { ...field, enabled: false } : field,
    );

    expect(withoutTitle).toHaveLength(options.fields.length - 1);
    expect(ok(decodeSearchOptions({ ...options, fields: withoutTitle }))).toBe(false);
    expect(ok(decodeBusinessDefaults({ ...discoveryDefaultsV1, options: { ...options, fields: withoutTitle } }))).toBe(
      false,
    );
    expect(ok(decodeSearchOptions({ ...options, fields: titleDisabled }))).toBe(true);
    expect(
      ok(
        decodeSearchOptions({
          ...options,
          fields: [
            ...options.fields,
            { enabled: true, key: { definitionRef: colourRef, kind: 'ATTRIBUTE' }, typo: false, weightClass: 'C' },
          ],
        }),
      ),
    ).toBe(true);
    expect(ok(decodeSearchOptionsPatch({ fields: [{ enabled: false, key: { kind: 'PRODUCT_TITLE' } }] }))).toBe(true);
    expect(ok(decodeSearchOptionsPatch({ fields: [] }))).toBe(true);
  });

  it('gives one Catalog definition one spelling, so it cannot get two settings in a layer', () => {
    const uppercaseTenantRef = { ...lowercaseRef, tenantId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' };

    expect(ok(decodeSearchOptionsPatch({ fields: [attributeFieldOf(lowercaseRef, true)] }))).toBe(true);
    expect(ok(decodeSearchOptionsPatch({ fields: [attributeFieldOf(uppercaseRef, true)] }))).toBe(false);
    expect(
      ok(
        decodeSearchOptionsPatch({
          fields: [attributeFieldOf(lowercaseRef, true), attributeFieldOf(uppercaseRef, false)],
        }),
      ),
    ).toBe(false);
    expect(ok(decodeSearchOptionsPatch({ fields: [attributeFieldOf(uppercaseTenantRef, true)] }))).toBe(false);
    expect(ok(decodeSearchOptionsPatch({ facetSelections: [attributeFacetOf(lowercaseRef, true, 0)] }))).toBe(true);
    expect(ok(decodeSearchOptionsPatch({ facetSelections: [attributeFacetOf(uppercaseRef, true, 0)] }))).toBe(false);
    expect(
      ok(
        decodeSearchOptionsPatch({
          facetSelections: [attributeFacetOf(lowercaseRef, true, 0), attributeFacetOf(uppercaseRef, false, 1)],
        }),
      ),
    ).toBe(false);
    expect(ok(decodeSearchOptionsPatch({ facetSelections: [attributeFacetOf(uppercaseTenantRef, true, 0)] }))).toBe(
      false,
    );
  });

  it('bounds class weights and requires every ordinary tier exactly once', () => {
    expect(ok(decodeSearchOptionsPatch({ classWeights: { A: 0 } }))).toBe(true);
    expect(ok(decodeSearchOptionsPatch({ classWeights: { A: 1001 } }))).toBe(false);
    expect(ok(decodeSearchOptionsPatch({ tierOrder: [...options.tierOrder].toReversed() }))).toBe(true);
    expect(ok(decodeSearchOptionsPatch({ tierOrder: options.tierOrder.slice(1) }))).toBe(false);
    expect(ok(decodeSearchOptionsPatch({ tierOrder: ['current_code', ...options.tierOrder.slice(1)] }))).toBe(false);
  });

  it('lets semantic-only take any ordinary position and keeps it out of the lexical order', () => {
    const semanticAboveTypo = [
      'exact_title',
      'direct',
      'morphology',
      'synonym',
      'semantic_only',
      'typo',
      'historical_code',
    ] as const;

    expect(ok(decodeSearchOptionsPatch({ tierOrder: semanticAboveTypo }))).toBe(true);
    expect(ok(decodeSearchOptions({ ...options, membershipMode: 'RANK_ONLY', tierOrder: semanticAboveTypo }))).toBe(
      true,
    );
    expect(
      ok(decodeSearchOptionsPatch({ tierOrder: semanticAboveTypo.filter((tier) => tier !== 'semantic_only') })),
    ).toBe(false);
    expect(lexicalTierOrder(semanticAboveTypo)).toStrictEqual([
      'exact_title',
      'direct',
      'morphology',
      'synonym',
      'typo',
      'historical_code',
    ]);
  });

  it('orders built-in facets without changing which of them are enabled', () => {
    const swapped = options.facetSelections.map((selection) => {
      if (selection.key.kind === 'BRAND') {
        return { ...selection, order: 0 };
      }
      return selection.key.kind === 'CATEGORY' ? { ...selection, order: 1 } : selection;
    });

    expect(ok(decodeFacetSelections(swapped))).toBe(true);
    expect(facetOrder(swapped).slice(0, 2)).toStrictEqual(['BRAND', 'CATEGORY']);
    expect(facetOrder(options.facetSelections).slice(0, 2)).toStrictEqual(['CATEGORY', 'BRAND']);
    expect(enabledFacets(swapped)).toStrictEqual(enabledFacets(options.facetSelections));
    expect(
      ok(
        decodeSearchOptionsPatch({
          facetSelections: [
            { key: { kind: 'BRAND' }, order: 0 },
            { key: { kind: 'CATEGORY' }, order: 1 },
          ],
        }),
      ),
    ).toBe(true);
    expect(ok(decodeSearchOptionsPatch({ facetSelections: [{ enabled: false, key: { kind: 'PRICE' } }] }))).toBe(true);
    expect(
      ok(decodeFacetSelection({ definitionRef: colourRef, enabled: true, key: { kind: 'BRAND' }, order: 0 })),
    ).toBe(false);
  });

  it('gives every effective facet its own position and keeps every built-in facet', () => {
    const [first, second, ...rest] = options.facetSelections;

    expect(ok(decodeFacetSelections([first, { ...second, order: first?.order }, ...rest]))).toBe(false);
    expect(ok(decodeFacetSelections(rest))).toBe(false);
    expect(
      ok(
        decodeSearchOptionsPatch({
          facetSelections: [
            { key: { kind: 'BRAND' }, order: 0 },
            { key: { kind: 'CATEGORY' }, order: 0 },
          ],
        }),
      ),
    ).toBe(false);
    expect(
      ok(
        decodeSearchOptionsPatch({
          facetSelections: [{ enabled: true, key: { kind: 'VARIANT_AXIS' } }],
        }),
      ),
    ).toBe(false);
  });

  it('keeps a Variant Axis apart from a descriptive attribute', () => {
    const axisField = { kind: 'VARIANT_AXIS_VALUE' } as const;
    const attributeField = { definitionRef: colourRef, kind: 'ATTRIBUTE' } as const;
    const axisFacet = { definitionRef: colourRef, kind: 'VARIANT_AXIS' } as const;
    const descriptiveFacet = { definitionRef: colourRef, kind: 'DESCRIPTIVE_ATTRIBUTE' } as const;

    expect(ok(decodeFieldKey(axisField))).toBe(true);
    expect(ok(decodeFieldKey(attributeField))).toBe(true);
    expect(ok(decodeFieldKey({ ...axisField, definitionRef: colourRef }))).toBe(false);
    expect(ok(decodeFieldKey({ kind: 'ATTRIBUTE' }))).toBe(false);
    expect(fieldKeyText(attributeField)).not.toBe(fieldKeyText(axisField));
    expect(fieldKeyText(attributeField)).not.toBe(fieldKeyText({ definitionRef: materialRef, kind: 'ATTRIBUTE' }));
    expect(facetSelectionKeyText(axisFacet)).not.toBe(facetSelectionKeyText(descriptiveFacet));
    expect(ok(decodeFacetSelection({ enabled: true, key: descriptiveFacet, order: 0 }))).toBe(true);
    expect(ok(decodeFacetSelection({ enabled: true, key: { ...descriptiveFacet, kind: 'AXIS' }, order: 0 }))).toBe(
      false,
    );
    expect(
      ok(
        decodeSearchOptionsPatch({
          facetSelections: [
            { enabled: false, key: axisFacet, order: 0 },
            { enabled: true, key: descriptiveFacet, order: 1 },
          ],
        }),
      ),
    ).toBe(true);
    expect(
      ok(
        decodeSearchOptionsPatch({
          facetSelections: [
            { enabled: true, key: descriptiveFacet, order: 0 },
            { enabled: false, key: descriptiveFacet, order: 1 },
          ],
        }),
      ),
    ).toBe(false);
  });

  it('lets a locale layer override language-scoped options only', () => {
    expect(ok(decodeLanguageSearchOptionsPatch({ morphologyEnabled: false, typoBudgets: { long: 1 } }))).toBe(true);
    expect(ok(decodeLanguageSearchOptionsPatch({ variantPolicy: 'BROAD_PRODUCT' }))).toBe(false);
    expect(ok(decodeLanguageSearchOptionsPatch({ autocompleteLimits: { products: 7 } }))).toBe(false);
  });

  it('holds at most one layer per address in a section', () => {
    const tenant = { kind: 'TENANT', options: { autocompleteLimits: { products: 7 } } } as const;
    const tenantCzech = { kind: 'TENANT_LOCALE', languageTag: 'cs', options: { morphologyEnabled: false } } as const;
    const storefront = {
      kind: 'STOREFRONT',
      options: { autocompleteLimits: { products: 4 } },
      storefrontAppId,
    } as const;
    const storefrontCzech = { kind: 'STOREFRONT_LOCALE', languageTag: 'cs', options: {}, storefrontAppId } as const;
    const layers = [tenant, tenantCzech, storefront, storefrontCzech];

    expect(ok(decodeOptionsSection({ layers, schemaVersion: 1 }))).toBe(true);
    expect(ok(decodeOptionsSection({ layers: [], schemaVersion: 1 }))).toBe(true);
    expect(ok(decodeOptionsSection({ layers: [...layers, storefrontCzech], schemaVersion: 1 }))).toBe(false);
    expect(
      ok(
        decodeOptionsSection({
          layers: [...layers, { ...storefront, storefrontAppId: otherStorefrontAppId }],
          schemaVersion: 1,
        }),
      ),
    ).toBe(true);
    expect(
      ok(
        decodeOptionsSection({
          layers: [{ ...tenantCzech, options: { variantPolicy: 'BROAD_PRODUCT' } }],
          schemaVersion: 1,
        }),
      ),
    ).toBe(false);
    expect(new Set(layers.map(optionsLayerKey)).size).toBe(layers.length);
    expect(optionsLayerKey(storefrontCzech)).not.toBe(optionsLayerKey({ ...storefrontCzech, languageTag: 'en' }));
    expect(layers.every((layer) => printable.test(optionsLayerKey(layer)))).toBe(true);
    expect(printable.test(fieldKeyText({ definitionRef: colourRef, kind: 'ATTRIBUTE' }))).toBe(true);
    expect(printable.test(facetSelectionKeyText({ definitionRef: colourRef, kind: 'VARIANT_AXIS' }))).toBe(true);
  });

  it('accepts only the canonical language tag the owner admits', () => {
    const scope = { languageTag: 'cs-CZ', storefrontAppId, tenantId };
    const longTag = 'en-US-x-abcdefgh-abcdefgh-abcdefgh-abcdefgh';

    expect(longTag.length).toBeGreaterThan(35);
    expect(ok(decodeConfigurationScope(scope))).toBe(true);
    expect(ok(decodeConfigurationScope({ ...scope, languageTag: longTag }))).toBe(true);
    expect(ok(decodeConfigurationScope({ ...scope, languageTag: 'not a tag' }))).toBe(false);
    expect(ok(decodeConfigurationScope({ ...scope, languageTag: 'CS' }))).toBe(false);
    expect(ok(decodeConfigurationScope({ ...scope, languageTag: 'cs-cz' }))).toBe(false);
    expect(ok(decodeOptionsSection(localeLayer('cs-CZ')))).toBe(true);
    expect(ok(decodeOptionsSection(localeLayer(longTag)))).toBe(true);
    expect(ok(decodeOptionsSection(localeLayer('CS')))).toBe(false);
    expect(ok(decodeOptionsSection(localeLayer('cs-cz')))).toBe(false);
    expect(ok(decodeOptionsSection(localeLayer('not a tag')))).toBe(false);
  });

  it('admits only strict Tenant and named Storefront configuration targets', () => {
    const tenant = { kind: 'TENANT' };
    const storefront = { kind: 'STOREFRONT', storefrontAppId };

    expect(ok(decodeConfigurationTarget(tenant))).toBe(true);
    expect(ok(decodeConfigurationTarget(storefront))).toBe(true);
    expect(ok(decodeConfigurationTarget({ kind: 'STOREFRONT' }))).toBe(false);
    expect(ok(decodeConfigurationTarget({ ...tenant, storefrontAppId }))).toBe(false);
    expect(ok(decodeConfigurationTarget({ ...storefront, languageTag: 'cs' }))).toBe(false);
    expect(ok(decodeConfigurationTarget({ kind: 'TENANT_LOCALE', languageTag: 'cs' }))).toBe(false);
    expect(ok(decodeConfigurationTarget({ ...storefront, kind: 'STOREFRONT_LOCALE', languageTag: 'cs' }))).toBe(false);
    expect(ok(decodeConfigurationTarget({ ...tenant, sellerId: tenantId }))).toBe(false);
    expect(ok(decodeConfigurationTarget({ ...storefront, tenantId }))).toBe(false);
  });

  it('addresses a configuration by Tenant, Storefront and language only', () => {
    const scope = { languageTag: 'cs', storefrontAppId, tenantId };

    expect(ok(decodeConfigurationScope(scope))).toBe(true);
    expect(ok(decodeConfigurationScope({ ...scope, marketId: tenantId }))).toBe(false);
    expect(ok(decodeConfigurationScope({ ...scope, storefrontAppId: 'Kitchen Shop' }))).toBe(false);
    expect(ok(decodeConfigurationScope({ ...scope, languageTag: '' }))).toBe(false);
  });
});
