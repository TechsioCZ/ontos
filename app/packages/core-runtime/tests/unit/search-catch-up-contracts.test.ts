import { DateTime, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  CORE_SEARCH_MAX_COVERED_CHANGE_KEYS,
  CoreSearchCoveredActivationSchema,
  CoreSearchCoveredChangeSchema,
  CoreSearchStagingPatchSchema,
} from '../../src/search/catch-up/contracts.ts';
import { validatePatchedCoverage } from '../../src/search/catch-up/coverage.ts';
import type { CoreSearchPatchedCoverageInput } from '../../src/search/catch-up/coverage.ts';

const unit = {
  moduleId: 'owner.catalog',
  projection: {
    projectionKey: 'example.search',
    sliceKey: 'public-en',
    writerModuleKey: 'example.writer',
  },
  resourceType: 'catalog.product',
  tenantId: '10000000-0000-4000-8000-000000000001',
};
const generationKey = '20000000-0000-4000-8000-000000000002';
const changeKey = 'catalog.changed:1';
const ref = {
  moduleId: unit.moduleId,
  resourceId: 'product-1',
  resourceType: unit.resourceType,
  tenantId: unit.tenantId,
};
const parseOptions = { onExcessProperty: 'error' } as const;
const activationInput = {
  ...unit,
  coverage: { ownerProof: 'rebuild-12' },
  coveredChangeKeys: [changeKey, 'catalog.changed:2'],
  coveredInvalidationRevision: '12',
  expectedActiveRevision: '3',
  expectedDigest: 'a'.repeat(64),
  expectedDocumentCount: 0,
  expectedInvalidationRevision: '10',
  generationKey,
  kind: 'activate',
} as const;
const decodeActivation = Schema.decodeUnknownSync(CoreSearchCoveredActivationSchema, parseOptions);
const activation = decodeActivation(activationInput);
const invalidations = activation.coveredChangeKeys.map((key, index) => ({
  changeKey: key,
  revision: String(11 + index),
  unit: activation,
}));
const patches = invalidations.map((row) => ({ ...row, generationKey: activation.generationKey }));
const valid: CoreSearchPatchedCoverageInput = {
  activation,
  currentInvalidationRevision: '12',
  invalidations,
  patches,
  stagingExpectedInvalidationRevision: '10',
};

const alternateRefFields = {
  moduleId: 'owner.inventory',
  resourceType: 'catalog.variant',
  tenantId: '10000000-0000-4000-8000-000000000002',
};
const document = {
  archived: false,
  facets: [],
  metadata: [],
  projectionVersion: '4',
  ref,
  searchableText: ['Example product'],
  subjectRef: { ...ref, resourceId: 'variant-1', resourceType: alternateRefFields.resourceType },
  title: 'Example product',
};
const deleteRef = { ...ref, resourceId: 'product-2' };
const patch = { ...unit, changeKey, deletes: [deleteRef], documents: [document], generationKey, kind: 'patch' };
const change = {
  changeKey,
  coverage: { ownerProof: 'change-11' },
  expectedActiveRevision: '3',
  expectedInvalidationRevision: '10',
};
const upsert = { document, kind: 'upsert' };
const deletion = { kind: 'delete', projectionVersion: '4', ref };
const decodeChange = Schema.decodeUnknownResult(CoreSearchCoveredChangeSchema, parseOptions);
const decodeActivationResult = Schema.decodeUnknownResult(CoreSearchCoveredActivationSchema, parseOptions);
const decodePatch = Schema.decodeUnknownResult(CoreSearchStagingPatchSchema, parseOptions);

it('requires projection identity on both covered mutations', () => {
  for (const mutation of [upsert, deletion]) {
    expect(
      Result.isSuccess(decodeChange({ ...change, mutations: [{ ...mutation, projection: unit.projection }] })),
    ).toBe(true);
    expect(Result.isFailure(decodeChange({ ...change, mutations: [mutation] }))).toBe(true);
  }
});

it('accepts only the ordered batch envelope within the impact-set bound', () => {
  const mutation = { ...deletion, projection: unit.projection };
  const batch = (length: number) =>
    Array.from({ length }, (_, index) => ({
      ...mutation,
      ref: { ...ref, resourceId: `product-${index}` },
    }));
  for (const [size, accepted] of [
    [0, false],
    [1, true],
    [1000, true],
    [1001, false],
  ] as const) {
    expect(Result.isSuccess(decodeChange({ ...change, mutations: batch(size) }))).toBe(accepted);
  }
  expect(Result.isFailure(decodeChange({ ...change, mutation }))).toBe(true);
  expect(Result.isFailure(decodeChange({ ...change, mutation, mutations: [mutation] }))).toBe(true);
});

it('checks uniqueness, scope, physical rows and technical fences on later members', () => {
  const first = { ...upsert, projection: unit.projection };
  const second = { ...deletion, projection: { ...unit.projection }, ref: deleteRef };
  expect(Result.isSuccess(decodeChange({ ...change, mutations: [first, second] }))).toBe(true);
  for (const later of [
    { ...second, ref },
    ...Object.entries(alternateRefFields).map(([field, value]) => ({
      ...second,
      ref: { ...deleteRef, [field]: value },
    })),
    ...Object.keys(unit.projection).map((field) => ({
      ...second,
      projection: { ...unit.projection, [field]: 'foreign' },
    })),
    { ...second, ref: { ...deleteRef, resourceId: 'invalid\u0000id' } },
    { ...first, document: { ...document, ref: deleteRef, title: ' ' } },
  ]) {
    expect(Result.isFailure(decodeChange({ ...change, mutations: [first, later] }))).toBe(true);
  }
  const mutations = [first, { ...second, projectionVersion: '5' }];
  expect(Result.isSuccess(decodeChange({ ...change, mutations }))).toBe(true);
  expect(Result.isFailure(decodeChange({ ...change, expectedProjectionVersion: '4', mutations }))).toBe(true);
});

it('checks physical index row text on both covered upserts and patch documents', () => {
  const boundary = { ...document, searchableText: [], title: 'X'.repeat(300) };
  const blank = { ...boundary, title: ' ' };
  const expanded = { ...boundary, searchableText: Array.from({ length: 45 }, () => 'ﬃ'.repeat(300)) };
  for (const [candidate, expected] of [
    [blank, false],
    [expanded, false],
    [boundary, true],
  ] as const) {
    expect(
      Result.isSuccess(
        decodeChange({
          ...change,
          mutations: [{ ...upsert, document: candidate, projection: unit.projection }],
        }),
      ),
    ).toBe(expected);
    expect(Result.isSuccess(decodePatch({ ...patch, documents: [candidate] }))).toBe(expected);
  }
});

it('rejects unknown envelope fields on all three commands under strict decoding', () => {
  const coveredChange = { ...change, mutations: [{ ...deletion, projection: unit.projection }] };
  expect(Result.isSuccess(decodeChange(coveredChange))).toBe(true);
  expect(Result.isFailure(decodeChange({ ...coveredChange, patched: true }))).toBe(true);
  expect(Result.isSuccess(decodePatch(patch))).toBe(true);
  expect(Result.isFailure(decodePatch({ ...patch, patched: true }))).toBe(true);
  const decode = Schema.decodeUnknownResult(CoreSearchCoveredActivationSchema, parseOptions);
  expect(Result.isSuccess(decode(activationInput))).toBe(true);
  expect(Result.isFailure(decode({ ...activationInput, patched: true }))).toBe(true);
});

class OwnerProof {
  readonly basis = 'owner-current';
}
const withAccessor = Object.defineProperty({}, 'basis', { enumerable: true, get: () => 'owner-current' });
const cyclic = { basis: 'owner-current', self: {} };
cyclic.self = cyclic;
const shared = { basis: 'owner-current' };
const nullPrototype = Object.assign(Object.create(null), { basis: 'owner-current', nested: [1, 'two', null] });
const extended = Object.assign(['owner-current'], { extra: true });
const holed: string[] = [];
holed[1] = 'owner-current';
const canonicalProofs = [
  null,
  true,
  false,
  0,
  -1.5,
  'owner-current',
  [],
  [null, true, 1, 'two', [shared, shared], { nested: { deep: [] } }],
  {},
  { basis: 'owner-current', keys: ['catalog.changed:1'], terminal: 12, verified: true },
  nullPrototype,
];
const nonCanonicalProofs = {
  accessor: withAccessor,
  'array hole': holed,
  'array with an extra own property': extended,
  bigint: 1n,
  'class instance': new OwnerProof(),
  'cyclic object': cyclic,
  date: DateTime.toDateUtc(DateTime.makeUnsafe(1)),
  infinity: { value: Number.POSITIVE_INFINITY },
  map: new Map([['basis', 'owner-current']]),
  nan: { value: Number.NaN },
  'negative zero': { n: -0 },
  set: new Set(['owner-current']),
  'undefined member': { basis: Option.getOrUndefined(Option.none<string>()) },
};
/** Whether each covered command decodes with the proof. */
const coverageCommands = {
  activation: (coverage: typeof Schema.Unknown.Type) =>
    Result.isSuccess(decodeActivationResult({ ...activationInput, coverage })),
  change: (coverage: typeof Schema.Unknown.Type) =>
    Result.isSuccess(decodeChange({ ...change, coverage, mutations: [{ ...deletion, projection: unit.projection }] })),
};

it('accepts canonical JSON coverage proofs on covered changes and activations', () => {
  for (const [command, decodes] of Object.entries(coverageCommands)) {
    for (const [index, proof] of canonicalProofs.entries()) {
      expect(decodes(proof), `${command}: proof ${index}`).toBe(true);
    }
  }
});

it('rejects every coverage proof that is not canonical JSON data', () => {
  for (const [command, decodes] of Object.entries(coverageCommands)) {
    for (const [name, proof] of Object.entries(nonCanonicalProofs)) {
      expect(decodes(proof), `${command}: ${name}`).toBe(false);
    }
  }
});

it('requires each catch-up revision fence to fit a canonical PostgreSQL bigint', () => {
  const max = '9223372036854775807';
  const invalid = ['9223372036854775808', '92233720368547758070', '-1', '01'];
  const coveredChange = { ...change, mutations: [{ ...deletion, projection: unit.projection }] };
  const decode = Schema.decodeUnknownResult(CoreSearchCoveredActivationSchema, parseOptions);
  const expectedFences = ['expectedActiveRevision', 'expectedInvalidationRevision'];
  for (const field of expectedFences) {
    for (const revision of ['0', max]) {
      expect(Result.isSuccess(decodeChange({ ...coveredChange, [field]: revision })), field).toBe(true);
    }
    for (const revision of invalid) {
      expect(Result.isFailure(decodeChange({ ...coveredChange, [field]: revision })), field).toBe(true);
    }
  }
  for (const field of [...expectedFences, 'coveredInvalidationRevision']) {
    for (const revision of ['0', max]) {
      expect(Result.isSuccess(decode({ ...activationInput, [field]: revision })), field).toBe(true);
    }
    for (const revision of invalid) {
      expect(Result.isFailure(decode({ ...activationInput, [field]: revision })), field).toBe(true);
    }
  }
});

it('requires staged delete IDs to be resource IDs representable as PostgreSQL text', () => {
  expect(Result.isSuccess(decodePatch({ ...patch, deletes: [{ ...deleteRef, resourceId: 'výrobek-📦' }] }))).toBe(true);
  for (const resourceId of ['', 'product-\u0000', 'product-\uD800']) {
    expect(Result.isFailure(decodePatch({ ...patch, deletes: [{ ...deleteRef, resourceId }] }))).toBe(true);
  }
});

it('requires same-unit primary refs without imposing the primary resource type on the subject', () => {
  expect(Result.isSuccess(decodePatch(patch))).toBe(true);
  for (const [field, value] of Object.entries(alternateRefFields)) {
    expect(Result.isFailure(decodePatch({ ...patch, deletes: [{ ...deleteRef, [field]: value }] })), field).toBe(true);
    expect(
      Result.isFailure(decodePatch({ ...patch, documents: [{ ...document, ref: { ...ref, [field]: value } }] })),
      field,
    ).toBe(true);
  }
  expect(Result.isFailure(decodePatch({ ...patch, changeKey: '\u0000' }))).toBe(true);
});

it('requires a nonempty patch with at most one operation per primary ref', () => {
  expect(Result.isFailure(decodePatch({ ...patch, deletes: [], documents: [] }))).toBe(true);
  expect(Result.isFailure(decodePatch({ ...patch, documents: [document, document] }))).toBe(true);
  expect(Result.isFailure(decodePatch({ ...patch, deletes: [deleteRef, deleteRef] }))).toBe(true);
  expect(Result.isFailure(decodePatch({ ...patch, deletes: [ref] }))).toBe(true);
  expect(Result.isSuccess(decodePatch({ ...patch, documents: [] }))).toBe(true);
  expect(Result.isSuccess(decodePatch(patch))).toBe(true);
});

it('accepts a complete interval without relying on row or receipt order', () => {
  const reverseRows = { invalidations: invalidations.toReversed() };
  const reverseReceipts = { patches: patches.toReversed() };
  for (const overrides of [{}, reverseRows, reverseReceipts, { ...reverseRows, ...reverseReceipts }]) {
    expect(Result.isSuccess(validatePatchedCoverage({ ...valid, ...overrides }))).toBe(true);
  }
});

it('accepts an empty interval at the live checkpoint', () => {
  expect(
    Result.isSuccess(
      validatePatchedCoverage({
        ...valid,
        activation: { ...activation, coveredChangeKeys: [], coveredInvalidationRevision: '10' },
        currentInvalidationRevision: '10',
        invalidations: [],
        patches: [],
      }),
    ),
  ).toBe(true);
});

it('rejects missing, extra, duplicate or conflicting change keys', () => {
  const [first, second] = patches;
  const [firstRow, secondRow] = invalidations;
  if (first === undefined || second === undefined || firstRow === undefined || secondRow === undefined) {
    expect.unreachable('two changes are required');
  }
  const cases: readonly Partial<CoreSearchPatchedCoverageInput>[] = [
    { patches: [first] },
    { patches: [...patches, second] },
    { patches: [first, first] },
    { patches: [first, { ...second, revision: first.revision }] },
    { invalidations: [firstRow, { ...secondRow, changeKey: firstRow.changeKey }] },
    { invalidations: [firstRow, { ...secondRow, revision: firstRow.revision }] },
    { activation: { ...activation, coveredChangeKeys: [first.changeKey, first.changeKey] } },
    { activation: decodeActivation({ ...activationInput, coveredChangeKeys: [changeKey, 'catalog.changed:3'] }) },
  ];
  for (const overrides of cases) {
    expect(Result.isFailure(validatePatchedCoverage({ ...valid, ...overrides }))).toBe(true);
  }
});

it('rejects each foreign unit field independently on ledger rows and receipts', () => {
  const variants = [
    ...Object.entries(alternateRefFields).map(([field, value]) => ({ [field]: value })),
    { projection: { ...unit.projection, projectionKey: 'example.other-search' } },
    { projection: { ...unit.projection, sliceKey: 'public-cs' } },
    { projection: { ...unit.projection, writerModuleKey: 'example.other-writer' } },
  ];
  for (const overrides of variants) {
    const other = decodeActivation({ ...activationInput, ...overrides });
    expect(
      Result.isFailure(
        validatePatchedCoverage({
          ...valid,
          invalidations: invalidations.map((row, index) => (index === 1 ? { ...row, unit: other } : row)),
        }),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        validatePatchedCoverage({
          ...valid,
          patches: patches.map((row, index) => (index === 1 ? { ...row, unit: other } : row)),
        }),
      ),
    ).toBe(true);
  }
});

it('rejects receipts from another generation', () => {
  const other = decodeActivation({ ...activationInput, generationKey: '20000000-0000-4000-8000-000000000003' });
  expect(
    Result.isFailure(
      validatePatchedCoverage({
        ...valid,
        patches: patches.map((row) => ({ ...row, generationKey: other.generationKey })),
      }),
    ),
  ).toBe(true);
});

it('rejects an incomplete interval even when every supplied row and receipt is in range', () => {
  expect(
    Result.isFailure(
      validatePatchedCoverage({
        ...valid,
        activation: decodeActivation({ ...activationInput, coveredInvalidationRevision: '13' }),
        currentInvalidationRevision: '13',
      }),
    ),
  ).toBe(true);
});

it('rejects a shifted interval even when rows and receipts match and cardinality is correct', () => {
  const shifted = invalidations.map((row) => ({ ...row, revision: String(Number(row.revision) + 1) }));
  expect(
    Result.isFailure(
      validatePatchedCoverage({
        ...valid,
        invalidations: shifted,
        patches: shifted.map((row) => ({ ...row, generationKey: activation.generationKey })),
      }),
    ),
  ).toBe(true);
});

it('rejects stale checkpoints', () => {
  expect(Result.isFailure(validatePatchedCoverage({ ...valid, currentInvalidationRevision: '13' }))).toBe(true);
  expect(Result.isFailure(validatePatchedCoverage({ ...valid, stagingExpectedInvalidationRevision: '9' }))).toBe(true);
});

it('accepts exactly 1000 covered keys and rejects 1001 at both boundaries', () => {
  const keys = Array.from(
    { length: CORE_SEARCH_MAX_COVERED_CHANGE_KEYS + 1 },
    (_, index) => `catalog.changed:${index}`,
  );
  const bounded = decodeActivation({
    ...activationInput,
    coveredChangeKeys: keys.slice(0, -1),
    coveredInvalidationRevision: '1010',
  });
  const rows = bounded.coveredChangeKeys.map((key, index) => ({
    changeKey: key,
    revision: String(index + 11),
    unit: bounded,
  }));
  const evidence = {
    ...valid,
    activation: bounded,
    currentInvalidationRevision: bounded.coveredInvalidationRevision,
    invalidations: rows,
    patches: rows.map((row) => ({ ...row, generationKey: bounded.generationKey })),
  };
  expect(Result.isSuccess(validatePatchedCoverage(evidence))).toBe(true);
  const excessive = { ...activationInput, coveredChangeKeys: keys, coveredInvalidationRevision: '1011' };
  expect(Result.isFailure(Schema.decodeUnknownResult(CoreSearchCoveredActivationSchema, parseOptions)(excessive))).toBe(
    true,
  );
  const extra = {
    changeKey: Schema.decodeUnknownSync(CoreSearchStagingPatchSchema.fields.changeKey, parseOptions)(keys.at(-1)),
    revision: '1011',
    unit: bounded,
  };
  expect(
    Result.isFailure(
      validatePatchedCoverage({
        ...evidence,
        activation: {
          ...bounded,
          coveredChangeKeys: [...bounded.coveredChangeKeys, extra.changeKey],
          coveredInvalidationRevision: '1011',
        },
        currentInvalidationRevision: '1011',
        invalidations: [...rows, extra],
        patches: [...evidence.patches, { ...extra, generationKey: bounded.generationKey }],
      }),
    ),
  ).toBe(true);
});
