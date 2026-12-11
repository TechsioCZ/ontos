import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  CATALOG_SEARCH_PARSE_OPTIONS,
  CatalogSearchCodeSchema,
  CatalogSearchPublicClassificationSchema,
  CatalogSearchRowSchema,
} from '../../src/domain/catalog-search-facts.ts';
import {
  CatalogSearchPublicValueSchema,
  CatalogSearchRecordedMemberSchema,
} from '../../src/domain/catalog-search-member.ts';

const tenantId = 'a1111111-1111-4111-8111-111111111111';
const foreignTenantId = '22222222-2222-4222-8222-222222222222';
const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: `commerce.catalog.${resourceType}`,
  tenantId,
});
const productRef = ref('product', '33333333-3333-4333-8333-333333333333');
const otherProductRef = ref('product', '33333333-3333-4333-8333-333333333334');
const variantRef = ref('variant', 'a4444444-4444-4444-8444-444444444444');
const siblingVariantRef = ref('variant', '44444444-4444-4444-8444-444444444445');
const cartonRef = ref('package-definition', '55555555-5555-4555-8555-555555555555');
const optionRef = ref('package-definition', '55555555-5555-4555-8555-555555555556');
const lengthRef = ref('attribute-definition', '66666666-6666-4666-8666-666666666666');
const colourRef = ref('attribute-definition', '66666666-6666-4666-8666-666666666667');
const redRef = ref('controlled-attribute-value', '77777777-7777-4777-8777-777777777777');
const blueRef = ref('controlled-attribute-value', '77777777-7777-4777-8777-777777777778');
const brandRef = ref('brand', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
const millimetreRef = ref('unit', '88888888-8888-4888-8888-888888888888');
const toolsRef = ref('product-category', '99999999-9999-4999-8999-999999999991');
const hardwareRef = ref('product-category', '99999999-9999-4999-8999-999999999992');
const gardenRef = ref('product-category', '99999999-9999-4999-8999-999999999993');

const digest = (seed: string) => seed.repeat(64);
const present = (seed: string) => ({ digest: digest(seed), state: 'PRESENT' });
const empty = (seed: string) => ({ digest: digest(seed), state: 'ESTABLISHED_EMPTY' });
const uses = ['MATCH', 'FACET', 'DISPLAY'];

const confirmedGtin = {
  _tag: 'CONFIRMED_GTIN',
  digits: '4006381333931',
  sourceRevision: 2,
  target: { contentRevision: 3, definitionRef: cartonRef, kind: 'PACKAGE_LEVEL' },
  uses: ['LOOKUP'],
};
const currentSku = {
  _tag: 'CURRENT_SKU',
  comparisonKey: 'AB-0012',
  displayCode: 'ab-0012',
  sourceRevision: 4,
  target: { kind: 'VARIANT', variantRef },
  uses: ['LOOKUP', 'DISPLAY'],
};
const historicalOptionSku = {
  _tag: 'HISTORICAL_SKU',
  comparisonKey: 'OLD-6PACK',
  sourceRevision: 1,
  target: { contentRevision: 5, definitionRef: optionRef, kind: 'PACKAGE_OPTION', roleRevision: 2 },
  uses: ['LOOKUP'],
};
const measuredLength = {
  definitionRef: lengthRef,
  definitionRevision: 2,
  scope: 'B2C_GUEST_DISCOVERY',
  sourceLevel: 'PRODUCT',
  sourceRevision: 6,
  uses,
  value: { amount: '12.50', dimension: 'length', kind: 'MEASUREMENT', unit: { revision: 3, unitRef: millimetreRef } },
};
const member = {
  axes: [
    {
      definitionRef: colourRef,
      definitionRevision: 1,
      values: [
        {
          uses,
          value: {
            kind: 'CONTROLLED',
            label: { locale: 'cs-CZ', revision: 2, text: 'červená', uses: ['DISPLAY'] },
            revision: 2,
            valueRef: redRef,
          },
        },
      ],
    },
  ],
  codes: [currentSku, historicalOptionSku, confirmedGtin],
  effectiveValues: [measuredLength],
  identityUses: ['DISPLAY'],
  lifecycle: 'ACTIVE',
  localized: { locale: 'cs-CZ', name: { text: 'Kladivo červené', uses: ['MATCH', 'DISPLAY'] }, revision: 3 },
  packages: [
    { contentRevision: 3, definitionRef: cartonRef, role: 'PACKAGE_LEVEL', uses },
    { contentRevision: 5, definitionRef: optionRef, role: 'SELECTABLE_OPTION', roleRevision: 2, uses },
  ],
  productRef,
  revision: 7,
  variantRef,
};
const candidate = {
  _tag: 'CANDIDATE',
  brand: { kind: 'WITHHELD' },
  categories: {
    ancestors: [{ ancestorRef: hardwareRef, uses: ['FACET'], viaDirectCategories: [toolsRef] }],
    direct: [
      {
        categoryRef: toolsRef,
        label: { locale: 'cs-CZ', revision: 1, text: 'Nářadí', uses: ['DISPLAY'] },
        uses: ['FACET', 'MATCH'],
      },
    ],
    revision: { assignments: 4, hierarchy: 9 },
  },
  description: { locale: 'cs-CZ', revision: 5, text: 'Kovové kladivo s dřevěnou násadou.', uses: ['DISPLAY', 'MATCH'] },
  docDigest: digest('a'),
  lifecycle: 'ACTIVE',
  locale: 'cs-CZ',
  productRef,
  productValues: [measuredLength],
  title: { locale: 'cs-CZ', revision: 5, text: 'Kladivo', uses: ['DISPLAY', 'MATCH'] },
  validUntil: { kind: 'UNBOUNDED' },
  variants: [member],
  vector: {
    attributes: present('1'),
    brand: present('2'),
    classification: { assignments: 4, hierarchy: 9 },
    codes: present('3'),
    localized: { revision: 5, state: 'PRESENT' },
    measurementUnits: present('4'),
    members: present('5'),
    packages: present('6'),
    product: 8,
    publicFields: present('7'),
  },
};
const establishedEmptyCandidate = {
  ...candidate,
  brand: { kind: 'UNKNOWN' },
  categories: { ancestors: [], direct: [], revision: { assignments: 0, hierarchy: 0 } },
  productValues: [],
  variants: [],
  vector: {
    ...candidate.vector,
    attributes: empty('1'),
    brand: empty('2'),
    classification: { assignments: 0, hierarchy: 0 },
    codes: empty('3'),
    measurementUnits: empty('4'),
    members: empty('5'),
    packages: empty('6'),
    publicFields: empty('7'),
  },
};
const sibling = { ...member, codes: [], packages: [], variantRef: siblingVariantRef };

const decodeRow = Schema.decodeUnknownSync(CatalogSearchRowSchema, CATALOG_SEARCH_PARSE_OPTIONS);
const decodeCode = Schema.decodeUnknownSync(CatalogSearchCodeSchema, CATALOG_SEARCH_PARSE_OPTIONS);
const decodeMember = Schema.decodeUnknownSync(CatalogSearchRecordedMemberSchema, CATALOG_SEARCH_PARSE_OPTIONS);
const decodeValue = Schema.decodeUnknownSync(CatalogSearchPublicValueSchema, CATALOG_SEARCH_PARSE_OPTIONS);
const decodeCodePlainly = Schema.decodeUnknownSync(CatalogSearchCodeSchema);
const decodeRowPlainly = Schema.decodeUnknownSync(CatalogSearchRowSchema);
const decodeRowOption = Schema.decodeUnknownOption(CatalogSearchRowSchema, CATALOG_SEARCH_PARSE_OPTIONS);
const decodes = <Row extends { readonly productRef: typeof productRef }>(row: Row): boolean =>
  Option.isSome(decodeRowOption(row));
const twoDirectCategories = (ancestors: readonly unknown[]) => ({
  ...candidate,
  categories: {
    ...candidate.categories,
    ancestors,
    direct: [
      { categoryRef: toolsRef, uses: ['FACET'] },
      { categoryRef: gardenRef, uses: ['FACET'] },
    ],
  },
});
const grantedFields = { ...establishedEmptyCandidate.vector, publicFields: present('7') };
const unlocalizedMember = {
  axes: [],
  codes: [],
  effectiveValues: [],
  identityUses: member.identityUses,
  lifecycle: member.lifecycle,
  packages: [],
  productRef,
  revision: member.revision,
  variantRef,
};
const encodeRow = Schema.encodeSync(CatalogSearchRowSchema);
const withCodes = (codes: readonly object[]) => ({
  ...candidate,
  variants: [{ ...member, codes }],
});
const facts = (row: { readonly productRef: typeof productRef }) => new Map(Object.entries(row));

it('round-trips a candidate with typed code attribution, a unit-bound measurement and grouped ancestors', () => {
  expect(facts(decodeRow(candidate))).toEqual(facts(candidate));
  expect(facts(encodeRow(decodeRow(candidate)))).toEqual(facts(candidate));
});

it('accepts established-empty families as a positive owner statement', () => {
  expect(facts(decodeRow(establishedEmptyCandidate))).toEqual(facts(establishedEmptyCandidate));
});

it('rejects facts under a family the owner established as empty', () => {
  expect(() => decodeRow({ ...candidate, vector: { ...candidate.vector, codes: empty('3') } })).toThrow();
  expect(() => decodeRow({ ...candidate, vector: { ...candidate.vector, measurementUnits: empty('4') } })).toThrow();
  expect(() => decodeRow({ ...candidate, vector: { ...candidate.vector, members: empty('5') } })).toThrow();
});

it('accepts a brand claim only under a populated brand family', () => {
  const claims = [
    { brandRef, kind: 'ASSIGNED', revision: 2, uses: ['FACET'] },
    { kind: 'CONFIRMED_UNBRANDED', revision: 2, uses: ['FACET'] },
    { kind: 'WITHHELD' },
  ];
  const populated = claims.map((brand) => ({
    ...establishedEmptyCandidate,
    brand,
    vector: { ...grantedFields, brand: present('2') },
  }));
  expect(populated.map((row) => facts(decodeRow(row)))).toEqual(populated.map(facts));
  const unpopulated = populated.map((row) => ({ ...row, vector: grantedFields }));
  expect(unpopulated.map(decodes)).toEqual([false, false, false]);
  expect(() => decodeRow({ ...establishedEmptyCandidate, brand: { kind: 'CONFIRMED_UNBRANDED' } })).toThrow();
});

it('rejects a brand claim, a category path or a recorded member that no public-field grant covers', () => {
  const ungranted = [
    {
      brand: { brandRef, kind: 'ASSIGNED', revision: 2, uses: ['FACET'] },
      vector: { ...establishedEmptyCandidate.vector, brand: present('2') },
    },
    {
      brand: { kind: 'CONFIRMED_UNBRANDED', revision: 2, uses: ['FACET'] },
      vector: { ...establishedEmptyCandidate.vector, brand: present('2') },
    },
    {
      categories: {
        ancestors: [{ ancestorRef: hardwareRef, uses: ['FACET'], viaDirectCategories: [toolsRef] }],
        direct: [{ categoryRef: toolsRef, uses: ['FACET'] }],
        revision: { assignments: 1, hierarchy: 0 },
      },
      vector: { ...establishedEmptyCandidate.vector, classification: { assignments: 1, hierarchy: 0 } },
    },
    {
      variants: [unlocalizedMember],
      vector: { ...establishedEmptyCandidate.vector, members: present('5') },
    },
    {
      variants: [
        {
          ...unlocalizedMember,
          packages: [
            { contentRevision: 5, definitionRef: optionRef, role: 'SELECTABLE_OPTION', roleRevision: 2, uses },
          ],
        },
      ],
      vector: { ...establishedEmptyCandidate.vector, members: present('5'), packages: present('6') },
    },
  ];
  const rows = ungranted.map((replacement) => ({ ...establishedEmptyCandidate, ...replacement }));
  const granted = rows.map((row) => ({ ...row, vector: { ...row.vector, publicFields: present('7') } }));
  expect(granted.map((row) => facts(decodeRow(row)))).toEqual(granted.map(facts));
  expect(rows.map(decodes)).toEqual([false, false, false, false, false]);
});

it('keeps opposite grants on two independently granted texts apart', () => {
  const matchedName = {
    description: { text: 'Červená rukojeť.', uses: ['DISPLAY'] },
    locale: 'cs-CZ',
    name: { text: 'Kladivo červené', uses: ['MATCH'] },
    revision: 3,
  };
  const shownName = {
    ...matchedName,
    description: { ...matchedName.description, uses: ['MATCH'] },
    name: { ...matchedName.name, uses: ['DISPLAY'] },
  };
  const matchable = [matchedName, shownName].map((localized) => {
    const decoded = decodeMember({ ...member, localized }).localized;
    expect(decoded).toEqual(localized);
    return [decoded?.name, decoded?.description].flatMap((text) =>
      text !== undefined && text.uses.includes('MATCH') ? [text.text] : [],
    );
  });
  expect(matchable).toEqual([['Kladivo červené'], ['Červená rukojeť.']]);
  expect(() => decodeMember({ ...member, localized: { ...matchedName, name: 'Kladivo červené' } })).toThrow();
  expect(() =>
    decodeMember({ ...member, localized: { ...matchedName, name: { text: 'Kladivo červené', uses: [] } } }),
  ).toThrow();
});

it('carries the permitted uses of brand and category facts and of their labels', () => {
  const label = { locale: 'cs-CZ', revision: 1, text: 'Nářadí' };
  const labelled = (pathUses: readonly string[], labelUses: readonly string[]) => ({
    ...candidate,
    brand: { brandRef, kind: 'ASSIGNED', label: { ...label, uses: labelUses }, revision: 2, uses: pathUses },
    categories: {
      ...candidate.categories,
      direct: [{ categoryRef: toolsRef, label: { ...label, uses: labelUses }, uses: pathUses }],
    },
  });
  const facetOnly = labelled(['FACET'], ['DISPLAY']);
  const matchOnly = labelled(['DISPLAY'], ['MATCH']);
  expect(facts(decodeRow(facetOnly))).toEqual(facts(facetOnly));
  expect(facts(decodeRow(matchOnly))).toEqual(facts(matchOnly));
  expect(facts(decodeRow(facetOnly))).not.toEqual(facts(decodeRow(matchOnly)));
  expect(() =>
    decodeRow({ ...candidate, categories: { ...candidate.categories, direct: [{ categoryRef: toolsRef }] } }),
  ).toThrow();
  expect(() =>
    decodeRow({ ...candidate, categories: { ...candidate.categories, direct: [{ categoryRef: toolsRef, label }] } }),
  ).toThrow();
  expect(() => decodeRow({ ...candidate, brand: { brandRef, kind: 'ASSIGNED', revision: 2 } })).toThrow();
  expect(() =>
    decodeRow({ ...candidate, brand: { brandRef, kind: 'ASSIGNED', label, revision: 2, uses: ['FACET'] } }),
  ).toThrow();
});

it('rejects a controlled value or measurement unit of another Tenant on a standalone public value', () => {
  const controlled = { ...measuredLength, value: { kind: 'CONTROLLED', revision: 2, valueRef: redRef } };
  expect(decodeValue(controlled)).toEqual(controlled);
  expect(decodeValue(measuredLength)).toEqual(measuredLength);
  expect(() =>
    decodeValue({ ...controlled, value: { ...controlled.value, valueRef: { ...redRef, tenantId: foreignTenantId } } }),
  ).toThrow();
  expect(() =>
    decodeValue({
      ...measuredLength,
      value: {
        ...measuredLength.value,
        unit: { revision: 3, unitRef: { ...millimetreRef, tenantId: foreignTenantId } },
      },
    }),
  ).toThrow();
});

it('rejects a special state beside another value of the same definition', () => {
  const none = { ...measuredLength, value: { kind: 'SPECIAL', state: 'NONE' } };
  const variantNone = { ...none, sourceLevel: 'VARIANT' };
  const otherDefinition = { ...none, definitionRef: colourRef };
  const specialAxis = (values: readonly unknown[]) => ({
    ...member,
    axes: [{ definitionRef: colourRef, definitionRevision: 1, values }],
  });
  expect(decodeRow({ ...candidate, productValues: [none], variants: [] })).toMatchObject({ productValues: [none] });
  expect(decodeRow({ ...candidate, productValues: [measuredLength, otherDefinition] })).toMatchObject({
    productValues: [measuredLength, otherDefinition],
  });
  expect(decodeMember({ ...member, effectiveValues: [variantNone] }).effectiveValues).toEqual([variantNone]);
  expect(decodeMember(specialAxis([{ uses, value: none.value }])).axes).toHaveLength(1);
  expect(() => decodeRow({ ...candidate, productValues: [none, measuredLength] })).toThrow();
  expect(() => decodeMember({ ...member, effectiveValues: [variantNone, measuredLength] })).toThrow();
  expect(() =>
    decodeMember(
      specialAxis([
        { uses, value: none.value },
        { uses, value: { kind: 'CONTROLLED', revision: 2, valueRef: redRef } },
      ]),
    ),
  ).toThrow();
});

it('rejects a measurement recorded only on an axis under established-empty measurement units', () => {
  const measuredAxis = {
    ...candidate,
    productValues: [],
    variants: [
      {
        ...member,
        axes: [{ definitionRef: lengthRef, definitionRevision: 2, values: [{ uses, value: measuredLength.value }] }],
        effectiveValues: [],
      },
    ],
  };
  expect(facts(decodeRow(measuredAxis))).toEqual(facts(measuredAxis));
  expect(() =>
    decodeRow({ ...measuredAxis, vector: { ...measuredAxis.vector, measurementUnits: empty('4') } }),
  ).toThrow();
});

it('rejects an authored public value under established-empty public fields and keeps the static title', () => {
  const authored = {
    ...establishedEmptyCandidate,
    productValues: [{ ...measuredLength, value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text: 'M8' } }],
    vector: { ...establishedEmptyCandidate.vector, attributes: present('1') },
  };
  const granted = { ...authored, vector: { ...authored.vector, publicFields: present('7') } };
  expect(facts(decodeRow(granted))).toEqual(facts(granted));
  expect(() => decodeRow(authored)).toThrow();
  expect(decodeRow(establishedEmptyCandidate)).toMatchObject({
    description: candidate.description,
    title: candidate.title,
  });
});

it('rejects a family whose emptiness is unverified rather than established', () => {
  expect(() => decodeRow({ ...candidate, vector: { ...candidate.vector, codes: { state: 'UNVERIFIED' } } })).toThrow();
  expect(() =>
    decodeRow({ ...candidate, vector: { ...candidate.vector, codes: { digest: '', state: 'PRESENT' } } }),
  ).toThrow();
});

it.each([
  { ...confirmedGtin, _tag: 'UNRESOLVED_GTIN' },
  { ...confirmedGtin, _tag: 'RETIRED_GTIN' },
  { ...confirmedGtin, _tag: 'HISTORICAL_GTIN' },
  { ...confirmedGtin, digits: '4006381333932' },
  { ...confirmedGtin, digits: 'AB-0012' },
  { ...currentSku, _tag: 'CONFIRMED_GTIN' },
])('rejects an unresolved, retired, historical or malformed GTIN %j', (code) => {
  expect(() => decodeCode(code)).toThrow();
  expect(() => decodeRow(withCodes([code]))).toThrow();
});

it('rejects an owner state smuggled beside a confirmed GTIN even without the contract parse options', () => {
  const smuggled = { ...confirmedGtin, state: 'RETIRED' };
  expect(Object.values(decodeCode(confirmedGtin))).toContain(confirmedGtin.digits);
  expect(Object.values(decodeCodePlainly(confirmedGtin))).toContain(confirmedGtin.digits);
  expect(facts(decodeRowPlainly(candidate))).toEqual(facts(candidate));
  expect(() => decodeCode(smuggled)).toThrow();
  expect(() => decodeCodePlainly(smuggled)).toThrow();
  expect(() => decodeRowPlainly(withCodes([smuggled]))).toThrow();
});

it('rejects an unknown property anywhere on a row under the contract parse options', () => {
  expect(() => decodeRow(withCodes([{ ...confirmedGtin, state: 'RETIRED' }]))).toThrow();
  expect(() => decodeRow({ ...candidate, internalReason: 'PRESENTATION_WITHHELD' })).toThrow();
  expect(() => decodeRow({ _tag: 'NOT_FOUND', productRef, title: candidate.title })).toThrow();
});

it('keeps the grant of each recorded value of one axis', () => {
  const blue = { uses: ['FACET'], value: { kind: 'CONTROLLED', revision: 1, valueRef: blueRef } };
  const red = { uses: ['MATCH'], value: { kind: 'CONTROLLED', revision: 2, valueRef: redRef } };
  const axes = [{ definitionRef: colourRef, definitionRevision: 1, values: [red, blue] }];
  expect(decodeMember({ ...member, axes })).toMatchObject({ axes });
  expect(decodeMember({ ...member, axes }).axes.flatMap(({ values }) => values.map((value) => value.uses))).toEqual([
    ['MATCH'],
    ['FACET'],
  ]);
  expect(() => decodeMember({ ...member, axes: [{ ...axes[0], uses, values: [red, blue] }] })).toThrow();
  expect(() => decodeMember({ ...member, axes: [{ ...axes[0], values: [red.value] }] })).toThrow();
});

it('keeps the stored dimension spelling and exact unit revision of a measured value', () => {
  expect(decodeMember(member).effectiveValues).toEqual([measuredLength]);
  expect(measuredLength.value).toMatchObject({ dimension: 'length', unit: { revision: 3, unitRef: millimetreRef } });
  expect(() =>
    decodeMember({
      ...member,
      effectiveValues: [{ ...measuredLength, value: { ...measuredLength.value, dimension: ' length' } }],
    }),
  ).toThrow();
});

it('keeps a member name and description as separate facts of one locale head', () => {
  const descriptionOnly = {
    description: { text: 'Červená rukojeť.', uses: ['DISPLAY'] },
    locale: 'cs-CZ',
    revision: 3,
  };
  const both = { ...descriptionOnly, name: { text: 'Kladivo červené', uses: ['MATCH'] } };
  expect(decodeMember({ ...member, localized: descriptionOnly }).localized).toEqual(descriptionOnly);
  expect(decodeMember({ ...member, localized: both }).localized).toEqual(both);
  expect(() => decodeMember({ ...member, localized: { locale: 'cs-CZ', revision: 3 } })).toThrow();
  expect(() =>
    decodeMember({ ...member, localized: { locale: 'cs-CZ', revision: 3, text: 'Kladivo červené' } }),
  ).toThrow();
});

it.each(['RETIRED', 'WORK_IN_PROGRESS'])('rejects a %s Variant as a recorded member', (lifecycle) => {
  expect(() => decodeMember({ ...member, lifecycle })).toThrow();
  expect(() => decodeRow({ ...candidate, variants: [{ ...member, lifecycle }] })).toThrow();
});

it('rejects a member ref of another Tenant that shares the UUID', () => {
  const foreignVariant = { ...variantRef, tenantId: foreignTenantId };
  expect(() =>
    decodeMember({ ...member, codes: [{ ...currentSku, target: { kind: 'VARIANT', variantRef: foreignVariant } }] }),
  ).toThrow();
  expect(() =>
    decodeMember({
      ...member,
      effectiveValues: [{ ...measuredLength, definitionRef: { ...lengthRef, tenantId: foreignTenantId } }],
    }),
  ).toThrow();
  expect(() => decodeMember({ ...member, productRef: { ...productRef, tenantId: foreignTenantId } })).toThrow();
});

it('rejects a Package Definition recorded under two members', () => {
  const twoMembers = { ...candidate, variants: [member, sibling] };
  expect(facts(decodeRow(twoMembers))).toEqual(facts(twoMembers));
  expect(() =>
    decodeRow({ ...candidate, variants: [member, { ...sibling, packages: [member.packages[0]] }] }),
  ).toThrow();
});

it('rejects two current SKUs on one target and a retained SKU repeated across siblings', () => {
  const secondCurrent = { ...currentSku, comparisonKey: 'AB-0013', displayCode: 'ab-0013' };
  const retained = { ...currentSku, _tag: 'HISTORICAL_SKU', comparisonKey: 'AB-0011', displayCode: 'ab-0011' };
  expect(decodeMember({ ...member, codes: [currentSku, retained] }).codes).toHaveLength(2);
  expect(() => decodeMember({ ...member, codes: [currentSku, secondCurrent] })).toThrow();
  expect(() =>
    decodeMember({ ...member, codes: [currentSku, { ...retained, comparisonKey: 'AB-0012', displayCode: 'AB-0012' }] }),
  ).toThrow();
  const siblingRetained = {
    _tag: 'HISTORICAL_SKU',
    comparisonKey: 'AB-0012',
    sourceRevision: 1,
    target: { kind: 'VARIANT', variantRef: siblingVariantRef },
    uses: ['LOOKUP'],
  };
  expect(decodeMember({ ...sibling, codes: [siblingRetained] }).codes).toHaveLength(1);
  expect(() => decodeRow({ ...candidate, variants: [member, { ...sibling, codes: [siblingRetained] }] })).toThrow();
});

it('keeps SKU and GTIN in separate namespaces and attributes a confirmed GTIN once', () => {
  const digitSku = {
    _tag: 'HISTORICAL_SKU',
    comparisonKey: confirmedGtin.digits,
    sourceRevision: 1,
    target: { kind: 'VARIANT', variantRef },
    uses: ['LOOKUP'],
  };
  expect(decodeMember({ ...member, codes: [confirmedGtin, digitSku] }).codes).toHaveLength(2);
  expect(() =>
    decodeMember({ ...member, codes: [confirmedGtin, { ...confirmedGtin, target: { kind: 'VARIANT', variantRef } }] }),
  ).toThrow();
});

it('rejects two categories that are each an ancestor of the other', () => {
  const toolsAboveGarden = { ancestorRef: toolsRef, uses: ['FACET'], viaDirectCategories: [gardenRef] };
  const gardenAboveTools = { ancestorRef: gardenRef, uses: ['FACET'], viaDirectCategories: [toolsRef] };
  const hardwareAboveBoth = { ancestorRef: hardwareRef, uses: ['FACET'], viaDirectCategories: [toolsRef, gardenRef] };
  const oneWay = twoDirectCategories([toolsAboveGarden, hardwareAboveBoth]);
  expect(facts(decodeRow(oneWay))).toEqual(facts(oneWay));
  expect(() => decodeRow(twoDirectCategories([toolsAboveGarden, gardenAboveTools]))).toThrow();
});

it('rejects an ancestor reached through itself or twice through one direct category', () => {
  const directAsAncestor = twoDirectCategories([
    { ancestorRef: toolsRef, uses: ['FACET'], viaDirectCategories: [gardenRef] },
  ]);
  expect(facts(decodeRow(directAsAncestor))).toEqual(facts(directAsAncestor));
  expect(() =>
    decodeRow(twoDirectCategories([{ ancestorRef: toolsRef, uses: ['FACET'], viaDirectCategories: [toolsRef] }])),
  ).toThrow();
  expect(() =>
    decodeRow(
      twoDirectCategories([{ ancestorRef: toolsRef, uses: ['FACET'], viaDirectCategories: [gardenRef, toolsRef] }]),
    ),
  ).toThrow();
  expect(() =>
    decodeRow(
      twoDirectCategories([{ ancestorRef: hardwareRef, uses: ['FACET'], viaDirectCategories: [toolsRef, toolsRef] }]),
    ),
  ).toThrow();
});

it('groups one ancestor per effective use set and never repeats an ancestor and via pair', () => {
  const facetThroughTools = { ancestorRef: hardwareRef, uses: ['FACET'], viaDirectCategories: [toolsRef] };
  const matchThroughGarden = { ancestorRef: hardwareRef, uses: ['MATCH'], viaDirectCategories: [gardenRef] };
  const pathSpecific = twoDirectCategories([facetThroughTools, matchThroughGarden]);
  expect(facts(decodeRow(pathSpecific))).toEqual(facts(pathSpecific));
  // The same use set twice is one group, and one via path cannot carry two use sets of the same ancestor.
  expect(() =>
    decodeRow(twoDirectCategories([facetThroughTools, { ...facetThroughTools, viaDirectCategories: [gardenRef] }])),
  ).toThrow();
  expect(() =>
    decodeRow(twoDirectCategories([facetThroughTools, { ...matchThroughGarden, viaDirectCategories: [toolsRef] }])),
  ).toThrow();
});

it('keeps a labelled and an unlabelled path with the same uses as two groups of one ancestor', () => {
  const label = { locale: candidate.locale, revision: 1, text: 'Nářadí' };
  const labelledThroughTools = {
    ancestorRef: hardwareRef,
    label: { ...label, uses: ['DISPLAY'] },
    uses: ['FACET'],
    viaDirectCategories: [toolsRef],
  };
  const unlabelledThroughGarden = { ancestorRef: hardwareRef, uses: ['FACET'], viaDirectCategories: [gardenRef] };
  const split = twoDirectCategories([labelledThroughTools, unlabelledThroughGarden]);
  expect(facts(decodeRow(split))).toEqual(facts(split));
  const otherLabelUse = {
    ...labelledThroughTools,
    label: { ...label, uses: ['MATCH'] },
    viaDirectCategories: [gardenRef],
  };
  const byLabelUse = twoDirectCategories([labelledThroughTools, otherLabelUse]);
  expect(facts(decodeRow(byLabelUse))).toEqual(facts(byLabelUse));
  // Identical uses and label grants are one group; a via path never carries two groups of one ancestor.
  expect(() =>
    decodeRow(
      twoDirectCategories([labelledThroughTools, { ...labelledThroughTools, viaDirectCategories: [gardenRef] }]),
    ),
  ).toThrow();
  expect(() =>
    decodeRow(
      twoDirectCategories([labelledThroughTools, { ...unlabelledThroughGarden, viaDirectCategories: [toolsRef] }]),
    ),
  ).toThrow();
});

it('carries the decided uses of the title and description and refuses a text without them', () => {
  const { uses: _titleUses, ...ungrantedTitle } = candidate.title;
  expect(() => decodeRow({ ...candidate, title: ungrantedTitle })).toThrow();
  expect(() => decodeRow({ ...candidate, title: { ...candidate.title, uses: [] } })).toThrow();
  const reordered = { ...candidate, title: { ...candidate.title, uses: ['MATCH', 'DISPLAY'] } };
  expect(facts(decodeRow(reordered))).toEqual(facts(reordered));
});

it('rejects a package level presented as a selectable Option', () => {
  const levelAsOption = { contentRevision: 3, definitionRef: cartonRef, kind: 'PACKAGE_OPTION', roleRevision: 1 };
  expect(() => decodeCode({ ...confirmedGtin, target: levelAsOption })).toThrow();
  expect(() => decodeMember({ ...member, codes: [{ ...historicalOptionSku, target: levelAsOption }] })).toThrow();
  expect(() =>
    decodeMember({
      ...member,
      packages: [{ contentRevision: 3, definitionRef: cartonRef, role: 'SELECTABLE_OPTION' }],
    }),
  ).toThrow();
  expect(() =>
    decodeCode({ ...currentSku, target: { contentRevision: 3, definitionRef: cartonRef, kind: 'PACKAGE_LEVEL' } }),
  ).toThrow();
});

it('rejects a code whose target is a sibling Variant, an unrecorded package or a generic Catalog ref', () => {
  expect(() =>
    decodeMember({ ...member, codes: [{ ...currentSku, target: { kind: 'VARIANT', variantRef: siblingVariantRef } }] }),
  ).toThrow();
  expect(() => decodeMember({ ...member, packages: [] })).toThrow();
  expect(() => decodeCode({ ...currentSku, target: variantRef })).toThrow();
  expect(() => decodeCode({ ...currentSku, target: { kind: 'VARIANT', variantRef: cartonRef } })).toThrow();
});

it('keeps SKU display separate from exact lookup and requires the Catalog-normalized key', () => {
  expect(() => decodeCode({ ...currentSku, uses: ['LOOKUP'] })).toThrow();
  expect(() => decodeCode({ ...currentSku, displayCode: 'AB0012' })).toThrow();
  expect(() => decodeCode({ ...currentSku, comparisonKey: 'ab-0012' })).toThrow();
  expect(() => decodeCode({ ...currentSku, comparisonKey: ' AB-0012' })).toThrow();
  expect(() => decodeCode({ ...historicalOptionSku, uses: [] })).toThrow();
});

it('rejects a member of another Product, of another Tenant, or listed twice', () => {
  expect(() => decodeRow({ ...candidate, variants: [{ ...member, productRef: otherProductRef }] })).toThrow();
  expect(() =>
    decodeRow({
      ...candidate,
      variants: [
        { ...member, codes: [], packages: [], variantRef: { ...variantRef, tenantId: otherProductRef.resourceId } },
      ],
    }),
  ).toThrow();
  expect(() => decodeRow({ ...candidate, variants: [member, member] })).toThrow();
});

it.each([
  { title: { ...candidate.title, locale: 'cs' } },
  { description: { ...candidate.description, locale: 'cs-cz' } },
  { locale: 'sk-SK' },
  { variants: [{ ...member, localized: { ...member.localized, locale: 'en-GB' } }] },
  {
    categories: {
      ...candidate.categories,
      direct: [
        {
          categoryRef: toolsRef,
          label: { locale: 'en', revision: 1, text: 'Tools', uses: ['DISPLAY'] },
          uses: ['FACET'],
        },
      ],
    },
  },
  {
    productValues: [
      { ...measuredLength, value: { kind: 'TEXT', language: { kind: 'EXACT', locale: 'en-GB' }, text: 'steel' } },
    ],
  },
])('rejects a relabelled locale %j', (replacement) => {
  expect(() => decodeRow({ ...candidate, ...replacement })).toThrow();
});

it('accepts explicitly nonlinguistic text and rejects a measurement without an exact unit revision', () => {
  const nonlinguistic = { ...measuredLength, value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text: 'M8' } };
  expect(decodeRow({ ...candidate, productValues: [nonlinguistic] })).toMatchObject({ productValues: [nonlinguistic] });
  const { unit, ...unbound } = measuredLength.value;
  expect(unit.revision).toBe(3);
  expect(() => decodeRow({ ...candidate, productValues: [{ ...measuredLength, value: unbound }] })).toThrow();
  expect(() =>
    decodeRow({ ...candidate, productValues: [{ ...measuredLength, value: { ...unbound, unit: 'mm' } }] }),
  ).toThrow();
  expect(() =>
    decodeRow({
      ...candidate,
      productValues: [{ ...measuredLength, value: { ...measuredLength.value, canonicalAmount: '0.0125' } }],
    }),
  ).toThrow();
});

it('rejects a candidate that is not ACTIVE, has no title, or whose vector names other revisions', () => {
  const { title, ...untitled } = candidate;
  expect(title.text).toBe('Kladivo');
  expect(() => decodeRow(untitled)).toThrow();
  expect(() => decodeRow({ ...candidate, title: { ...title, text: '' } })).toThrow();
  expect(() => decodeRow({ ...candidate, lifecycle: 'RETIRED' })).toThrow();
  expect(() =>
    decodeRow({ ...candidate, vector: { ...candidate.vector, localized: { state: 'ESTABLISHED_ABSENT' } } }),
  ).toThrow();
  expect(() =>
    decodeRow({ ...candidate, vector: { ...candidate.vector, classification: { assignments: 5, hierarchy: 9 } } }),
  ).toThrow();
  expect(() =>
    decodeRow({
      ...candidate,
      categories: {
        ...candidate.categories,
        ancestors: [{ ancestorRef: hardwareRef, uses: ['FACET'], viaDirectCategories: [hardwareRef] }],
      },
    }),
  ).toThrow();
});

it('decodes not-candidate and not-found rows without any public fact', () => {
  const retired = {
    _tag: 'NOT_CANDIDATE',
    lifecycle: 'RETIRED',
    productRef,
    reason: 'PRODUCT_NOT_ACTIVE',
    vector: { localized: { revision: 5, state: 'PRESENT' }, product: 8 },
  };
  const untranslated = {
    ...retired,
    lifecycle: 'ACTIVE',
    reason: 'LOCALIZED_FACTS_ABSENT',
    vector: { localized: { state: 'ESTABLISHED_ABSENT' }, product: 8 },
  };
  const notFound = { _tag: 'NOT_FOUND', productRef };
  expect(facts(decodeRow(retired))).toEqual(facts(retired));
  expect(facts(decodeRow(untranslated))).toEqual(facts(untranslated));
  expect(facts(decodeRow(notFound))).toEqual(facts(notFound));
  expect(() => decodeRow({ ...retired, lifecycle: 'ACTIVE' })).toThrow();
  expect(() => decodeRow({ ...untranslated, reason: 'TITLE_ABSENT' })).toThrow();
  expect(() => decodeRow({ ...retired, title: candidate.title })).toThrow();
  expect(() => decodeRow({ ...notFound, lifecycle: 'RETIRED' })).toThrow();
});

it('round-trips an independently granted controlled ref and label on axes and public values', () => {
  const label = { locale: 'cs-CZ', revision: 2, text: 'červená' };
  const controlled = { kind: 'CONTROLLED', label: { ...label, uses: ['DISPLAY'] }, revision: 2, valueRef: redRef };
  const axis = { definitionRef: colourRef, definitionRevision: 2, values: [{ uses: ['FACET'], value: controlled }] };
  const axisMember = { ...member, axes: [axis] };
  const publicValue = { ...measuredLength, definitionRef: colourRef, uses: ['FACET'], value: controlled };
  const encodeMember = Schema.encodeSync(CatalogSearchRecordedMemberSchema);
  const encodeValue = Schema.encodeSync(CatalogSearchPublicValueSchema);
  expect(encodeMember(decodeMember(axisMember))).toEqual(axisMember);
  expect(encodeValue(decodeValue(publicValue))).toEqual(publicValue);
  const ungranted = { ...controlled, label };
  expect(() => decodeValue({ ...publicValue, value: ungranted })).toThrow();
  expect(() =>
    decodeMember({ ...member, axes: [{ ...axis, values: [{ uses: ['FACET'], value: ungranted }] }] }),
  ).toThrow();
});

it('retains the exact current lookup target with independent Variant and option disclosure grants', () => {
  const code = { ...historicalOptionSku, _tag: 'CURRENT_SKU', comparisonKey: 'NEW-6PACK', uses: ['LOOKUP'] };
  const granted = ['MATCH', 'DISPLAY'];
  const matchOnly = ['MATCH'];
  const evidence = (identityUses: readonly string[], optionUses: readonly string[]) => ({
    ...member,
    codes: [code],
    identityUses,
    packages: [
      { contentRevision: 5, definitionRef: optionRef, role: 'SELECTABLE_OPTION', roleRevision: 2, uses: optionUses },
    ],
  });
  const samples = [
    evidence(matchOnly, matchOnly),
    evidence(granted, granted),
    evidence(matchOnly, granted),
    evidence(granted, matchOnly),
  ];
  const encodeMember = Schema.encodeSync(CatalogSearchRecordedMemberSchema);
  const decoded = samples.map((sample) => decodeMember(sample));
  expect(decoded.map((sample) => encodeMember(sample))).toEqual(samples);
  expect(
    decoded.map(
      ({ identityUses, packages }) =>
        identityUses.includes('DISPLAY') && packages.some(({ uses: roleUses }) => roleUses.includes('DISPLAY')),
    ),
  ).toEqual([false, true, false, false]);
});

it('requires a single Tenant and an established assignment revision on standalone classification', () => {
  const decodeClassification = Schema.decodeUnknownSync(
    CatalogSearchPublicClassificationSchema,
    CATALOG_SEARCH_PARSE_OPTIONS,
  );
  const { categories } = candidate;
  expect(decodeClassification(categories)).toEqual(categories);
  expect(decodeClassification(establishedEmptyCandidate.categories)).toEqual(establishedEmptyCandidate.categories);
  expect(() =>
    decodeClassification({
      ...categories,
      ancestors: [
        { ancestorRef: { ...hardwareRef, tenantId: foreignTenantId }, uses, viaDirectCategories: [toolsRef] },
      ],
    }),
  ).toThrow();
  expect(() =>
    decodeClassification({
      ...categories,
      ancestors: [],
      direct: [
        { categoryRef: toolsRef, uses },
        { categoryRef: { ...gardenRef, tenantId: foreignTenantId }, uses },
      ],
    }),
  ).toThrow();
  expect(() => decodeClassification({ ...categories, revision: { assignments: 0, hierarchy: 9 } })).toThrow();
});

it('reconciles visible observations by source subject, definition and revision', () => {
  const none = { ...measuredLength, value: { kind: 'SPECIAL', state: 'NONE' } };
  const row = { ...candidate, productValues: [none] };
  expect(decodes(row)).toBe(false);
  expect(
    decodes({
      ...row,
      variants: [
        { ...member, effectiveValues: [none] },
        { ...sibling, effectiveValues: [none] },
      ],
    }),
  ).toBe(true);
  expect(
    decodes({ ...row, variants: [{ ...member, effectiveValues: [{ ...measuredLength, sourceLevel: 'VARIANT' }] }] }),
  ).toBe(true);
  expect(
    decodes({ ...row, variants: [{ ...member, effectiveValues: [{ ...measuredLength, sourceRevision: 7 }] }] }),
  ).toBe(true);
});

it('rejects uppercase UUID aliases at standalone and row discovery boundaries', () => {
  const alias = { ...variantRef, resourceId: variantRef.resourceId.toUpperCase() };
  expect(() => decodeCode({ ...currentSku, target: { ...currentSku.target, variantRef: alias } })).toThrow();
  expect(() =>
    decodeValue({
      ...measuredLength,
      definitionRef: { ...lengthRef, tenantId: tenantId.toUpperCase() },
      value: { kind: 'SPECIAL', state: 'NONE' },
    }),
  ).toThrow();
  expect(decodes({ ...candidate, variants: [unlocalizedMember, { ...unlocalizedMember, variantRef: alias }] })).toBe(
    false,
  );
  expect(
    decodes({ ...candidate, variants: [unlocalizedMember, { ...unlocalizedMember, variantRef: siblingVariantRef }] }),
  ).toBe(true);
});

it('reconciles special axis and effective facts for the same member definition', () => {
  const none = { kind: 'SPECIAL', state: 'NONE' };
  const value = { ...measuredLength, definitionRef: colourRef, value: none };
  const concreteAxis = { ...member, effectiveValues: [value] };
  const solitaryAxis = { definitionRef: colourRef, definitionRevision: 2, values: [{ uses, value: none }] };
  const matching = { ...concreteAxis, axes: [solitaryAxis] };
  const differentState = { ...matching, effectiveValues: [{ ...value, value: { ...none, state: 'UNKNOWN' } }] };
  const differentDefinition = { ...concreteAxis, effectiveValues: [{ ...value, definitionRef: lengthRef }] };
  const withMember = (variant: typeof concreteAxis | typeof matching) => ({
    ...candidate,
    productValues: [],
    variants: [variant],
  });
  expect(() => decodeMember(concreteAxis)).toThrow();
  expect(() => decodeMember(differentState)).toThrow();
  expect(decodeMember(matching)).toEqual(matching);
  expect(decodeMember(differentDefinition)).toEqual(differentDefinition);
  expect(
    [concreteAxis, differentState, matching, differentDefinition].map((variant) => decodes(withMember(variant))),
  ).toEqual([false, false, true, true]);
});

it('rejects embedded NUL in Catalog text before downstream storage', () => {
  const text = 'a\u0000b';
  expect(() => decodeRow({ ...candidate, title: { ...candidate.title, text } })).toThrow();
  expect(() => decodeValue({ ...measuredLength, value: { ...measuredLength.value, dimension: text } })).toThrow();
  expect(() => decodeCode({ ...currentSku, comparisonKey: text.toUpperCase(), displayCode: text })).toThrow();
});
