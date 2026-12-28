import { randomUUID } from 'node:crypto';

import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { AssortmentCatalogSelectionSchema } from '../../shared/domain/decision-contracts.ts';
import {
  assortmentSelectionOf,
  catalogRevisionNumberOfToken,
  catalogRevisionTokenOfNumber,
  catalogSelectionOf,
  hasDuplicateSelections,
} from '../../src/integrations/catalog-purchase-owner-readers.ts';

const tenantId = randomUUID();
const ref = (resourceType: string, resourceId = randomUUID()) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${resourceType}`,
  tenantId,
});
const revision = (resourceType: string, token: string, resourceId = randomUUID()) => ({
  ownerModuleId: 'commerce.catalog',
  revision: token,
  sourceRef: ref(resourceType, resourceId),
});
const base = { productRef: ref('product'), variantRef: ref('variant') };
const selectionOf = (extra: Partial<typeof AssortmentCatalogSelectionSchema.Encoded>) =>
  Schema.decodeUnknownSync(AssortmentCatalogSelectionSchema)({
    configuration: { kind: 'NONE' },
    variantKind: 'ATOMIC',
    ...base,
    ...extra,
  });
const catalogOf = (selection: ReturnType<typeof selectionOf>) =>
  Option.map(catalogSelectionOf(selection), (mapped) => Schema.encodeSync(CatalogSelectionSchema)(mapped));

/*
 * Assortment states a Selection in its own words; Catalog reads it only when every revision is an owner sequence number
 * and every Configuration value is a choice text. Anything else is not asked, never guessed.
 */
it('maps a Variant, a Package Option, a Configuration and a Set to the Catalog Selection they name', () => {
  const variant = catalogOf(selectionOf({}));
  expect(Option.isSome(variant) && variant.value).toMatchObject({
    productRef: base.productRef,
    variantRef: base.variantRef,
  });
  expect(Option.isSome(variant) && 'packageOption' in variant.value).toBe(false);

  const packageDefinition = revision('package-definition', '4');
  const option = catalogOf(
    selectionOf({
      packageOption: { contentRevision: packageDefinition, packageOptionRef: packageDefinition.sourceRef },
    }),
  );
  expect(Option.isSome(option) && option.value.packageOption).toEqual({
    contentRevision: { resourceRef: packageDefinition.sourceRef, revision: 4 },
    optionRef: packageDefinition.sourceRef,
  });

  const definition = revision('configuration-definition', '2');
  const configured = catalogOf(
    selectionOf({ configuration: { definitionRevision: definition, kind: 'CONFIGURED', value: { mount: 'A' } } }),
  );
  expect(Option.isSome(configured) && configured.value.configuration).toMatchObject({
    choices: [{ choiceKey: 'mount', value: 'A' }],
    definition: { resourceRef: definition.sourceRef, revision: 2 },
  });

  const composition = revision('set-composition', '7');
  const set = catalogOf(selectionOf({ setCompositionRevision: composition, variantKind: 'SET' }));
  expect(Option.isSome(set) && set.value.setComposition).toEqual({ resourceRef: composition.sourceRef, revision: 7 });
});

it('does not ask Catalog about what it cannot read', () => {
  const definition = revision('configuration-definition', '2');
  // A Configuration value that is not a choice text.
  expect(
    Option.isNone(
      catalogSelectionOf(
        selectionOf({ configuration: { definitionRevision: definition, kind: 'CONFIGURED', value: { depth: 3 } } }),
      ),
    ),
  ).toBe(true);
  // A revision that is not an owner sequence number, for each of the three revisions a Selection can pin.
  for (const token of ['r1', '0', '01', '2147483648000']) {
    expect(
      Option.isNone(
        catalogSelectionOf(
          selectionOf({
            configuration: {
              definitionRevision: revision('configuration-definition', token),
              kind: 'CONFIGURED',
              value: { a: 'b' },
            },
          }),
        ),
      ),
      token,
    ).toBe(true);
    expect(
      Option.isNone(
        catalogSelectionOf(
          selectionOf({ setCompositionRevision: revision('set-composition', token), variantKind: 'SET' }),
        ),
      ),
      token,
    ).toBe(true);
  }
});

/*
 * Assortment's revision text and Catalog's revision number are one mapping, in both directions: the canonical decimal
 * text of a number in Catalog's range, and nothing else.
 */
it('maps an Assortment revision text to a Catalog revision number only when the text is its canonical form', () => {
  for (const token of ['1', '7', '10', '2147483647']) {
    const number = catalogRevisionNumberOfToken(token);
    expect(Option.isSome(number) && catalogRevisionTokenOfNumber(number.value), token).toBe(token);
  }
  for (const token of [
    '',
    '0',
    '00',
    '01',
    '+1',
    '-1',
    '1.0',
    '1e3',
    ' 1',
    '1 ',
    '0x1',
    '2147483648',
    '12345678901',
    'r1',
  ]) {
    expect(Option.isNone(catalogRevisionNumberOfToken(token)), token).toBe(true);
  }
});

it('asks Catalog only about revisions Catalog owns', () => {
  // The same numeric text, stated by another owner module: never a Catalog revision.
  const own = revision('configuration-definition', '2');
  const foreign = {
    ownerModuleId: 'commerce.other',
    revision: '2',
    sourceRef: {
      ...own.sourceRef,
      moduleId: 'commerce.other',
      resourceType: 'commerce.other.configuration-definition',
    },
  };
  expect(
    Option.isNone(
      catalogSelectionOf(
        selectionOf({ configuration: { definitionRevision: foreign, kind: 'CONFIGURED', value: { a: 'b' } } }),
      ),
    ),
  ).toBe(true);
});

const catalogComponent = (variantRef = base.variantRef) =>
  Schema.decodeUnknownSync(CatalogSelectionSchema)({ productRef: base.productRef, variantRef });
interface CatalogRevisionFixture {
  readonly resourceRef: ReturnType<typeof ref>;
  readonly revision: number;
  readonly revisionId?: string;
}
const catalogRevisionOf = (
  resourceType: string,
  revisionNumber: number,
  extra: { readonly revisionId?: string } = {},
): CatalogRevisionFixture => ({
  resourceRef: ref(resourceType),
  revision: revisionNumber,
  ...extra,
});
const configurationOf = (
  choice: { readonly attributeDefinition?: CatalogRevisionFixture; readonly unit?: CatalogRevisionFixture },
  definitionExtra: { readonly revisionId?: string } = {},
) => ({
  configuration: {
    choices: [{ choiceKey: 'mount', value: 'A', ...choice }],
    definition: catalogRevisionOf('configuration-definition', 3, definitionExtra),
    productRef: base.productRef,
    variantRef: base.variantRef,
  },
});

const configuredComponent = (configured: ReturnType<typeof configurationOf>) =>
  Schema.decodeUnknownSync(CatalogSelectionSchema)({
    configuration: configured.configuration,
    productRef: base.productRef,
    variantRef: base.variantRef,
  });

/*
 * A Set component is an Assortment constituent only when Assortment can state every revision the Catalog selection
 * pins; a choice tied to an Attribute Definition or Unit revision, or a revision with an owner revision identifier, is
 * refused rather than stated without it.
 */
it('states a Catalog Set component to Assortment exactly, or not at all', () => {
  const plain = assortmentSelectionOf(configuredComponent(configurationOf({})));
  expect(Option.isSome(plain) && plain.value.configuration).toMatchObject({
    kind: 'CONFIGURED',
    value: { mount: 'A' },
  });
  const definition = Option.isSome(plain) && plain.value.configuration.kind === 'CONFIGURED' ? plain.value : undefined;
  expect(definition?.configuration.kind === 'CONFIGURED' && definition.configuration.definitionRevision.revision).toBe(
    '3',
  );
  // The mapping is reversible: Catalog's own selection is what Assortment would ask about.
  expect(Option.isSome(plain) && Option.isSome(catalogSelectionOf(plain.value))).toBe(true);

  for (const refused of [
    configurationOf({ attributeDefinition: catalogRevisionOf('attribute-definition', 2) }),
    configurationOf({ unit: catalogRevisionOf('unit', 2) }),
    configurationOf({}, { revisionId: randomUUID() }),
  ]) {
    expect(Option.isNone(assortmentSelectionOf(configuredComponent(refused)))).toBe(true);
  }
});

it('refuses Set components that name one Selection twice', () => {
  const first = catalogComponent();
  const other = catalogComponent(ref('variant'));
  expect(hasDuplicateSelections([{ selection: first }, { selection: other }])).toBe(false);
  expect(hasDuplicateSelections([{ selection: first }, { selection: other }, { selection: first }])).toBe(true);
});
