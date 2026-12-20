import { NodeCrypto } from '@effect/platform-node';
import { Context, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { CoreDatabase } from '../../src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../src/db/database-identities.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from './database-identities.ts';
import { coreRelations } from '../../src/db/schema.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import { LexicalScopeSchema } from '../../src/search/lexical/contracts.ts';
import type { LexicalRequestInput } from '../../src/search/lexical/contracts.ts';
import { CS_LEXICON_DATA_V1 } from '../../src/search/lexical/morphology/cs-data-v1.ts';
import {
  CS_MORPHOLOGY_ANALYZER_ID,
  CS_MORPHOLOGY_ANALYZER_VERSION,
  CS_MORPHOLOGY_DICTIONARY_ID,
} from '../../src/search/lexical/morphology/cs-lexicon.ts';
import { czechMorphologyDictionaryLayer } from '../../src/search/lexical/morphology/live.ts';
import { CoreSearchProjectionStore } from '../../src/search/projection-store.ts';
import type {
  makeInMemoryCoreSearchProjectionStore,
  CoreSearchProjectionRegistration,
  CoreSearchProjectionStoreService,
} from '../../src/search/projection.ts';
import {
  CORE_SEARCH_TIER_MECHANISMS,
  CoreSearchStructuredProfileSchema,
  CoreSearchProjectionUnitSchema,
  CoreSearchStructuredStore,
  coreSearchStructuredProfileFingerprint,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredDocumentInput,
  CoreSearchStructuredPageRequestInput,
} from '../../src/search/structured/contracts.ts';
import type { makeInMemoryCoreSearchStructuredSearch } from '../../src/search/structured/in-memory.ts';
import { testDatabaseClients } from './database.ts';
import type { makeTestDatabaseFromClient } from './database.ts';

const projection = { projectionKey: 'test.products', sliceKey: 'store-one/cs', writerModuleKey: 'test.discovery' };
/** The slice of a second unit of the same projection, read only as a group beside the fixture unit's page. */
const requiringSlice = 'store-one/cs/requiring';
const moduleId = 'test.catalog';
const resourceType = 'test.catalog.product';
const topic = 'test.catalog.changed.v1';
const workerKey = 'test.discovery.project-products';
const identityInput = {
  analyzerId: CS_MORPHOLOGY_ANALYZER_ID,
  analyzerVersion: CS_MORPHOLOGY_ANALYZER_VERSION,
  dictionaryId: CS_MORPHOLOGY_DICTIONARY_ID,
  dictionaryVersion: CS_LEXICON_DATA_V1.dataVersion,
};
export const price = 'price';
const variantRole = 'variant-label';
const profileInput = {
  analyzer: { identity: identityInput, kind: 'morphology' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [price],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: variantRole, typo: false, weightClass: 'C' },
  ],
} as const;

const sofa = 'sofa';
const couch = 'couch';
const seat = 'seat';
const slot = (text: string, index: number): LexicalRequestInput['slots'][number] => ({
  alternatives: [{ kind: 'token', text }],
  id: `slot-${index}`,
});
interface FixtureConstructors {
  /** Index each word of a connector-joined title token too (`connectorWords` on the title role). */
  readonly connectorWords?: boolean | undefined;
  readonly facetDictionaryBinding?: string | undefined;
  /** Rank a title that begins with the query first inside its tier (`leadingTitle`). */
  readonly leadingTitle?: boolean | undefined;
  readonly makeCoreSearchProjectionStoreLive: (
    registrations: readonly CoreSearchProjectionRegistration[],
  ) => Layer.Layer<CoreSearchProjectionStore, never, CoreDatabase | DatabaseIdentityEnrollmentContext>;
  readonly makeCoreSearchStructuredStoreLive: (
    registrations: readonly CoreSearchProjectionRegistration[],
  ) => Layer.Layer<CoreSearchStructuredStore, never, CoreDatabase | DatabaseIdentityEnrollmentContext>;
  readonly makeInMemoryCoreSearchProjectionStore: typeof makeInMemoryCoreSearchProjectionStore;
  readonly makeInMemoryCoreSearchStructuredSearch: typeof makeInMemoryCoreSearchStructuredSearch;
  readonly makeTestDatabaseFromClient: typeof makeTestDatabaseFromClient;
}

export const structuredFixture = Effect.fn('StructuredSearchTest.fixture')(function* makeStructuredFixture({
  connectorWords,
  facetDictionaryBinding,
  leadingTitle,
  makeCoreSearchProjectionStoreLive,
  makeCoreSearchStructuredStoreLive,
  makeInMemoryCoreSearchProjectionStore,
  makeInMemoryCoreSearchStructuredSearch,
  makeTestDatabaseFromClient,
}: FixtureConstructors) {
  const { admin, runtime } = yield* testDatabaseClients;
  const tenantId = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* cleanGenerationFixture() {
      yield* admin.unsafe('delete from core.search_projection_invalidations where tenant_id = $1', [tenantId]);
      yield* admin.unsafe('delete from core.search_index_entries where tenant_id = $1', [tenantId]);
      yield* admin.unsafe('delete from core.search_projection_rebuilds where tenant_id = $1', [tenantId]);
      yield* admin.unsafe('delete from core.search_structured_scopes where tenant_id = $1', [tenantId]);
      yield* admin.unsafe('delete from core.tenants where tenant_id = $1', [tenantId]);
    }).pipe(Effect.orDie),
  );
  yield* admin.unsafe(
    "insert into core.tenants (tenant_id, slug, name, status, default_locale) values ($1, $2, 'Registered search test', 'active', 'cs')",
    [tenantId, `registered-search-${tenantId}`],
  );
  const executor = yield* makeTestDatabaseFromClient(runtime, coreRelations);
  const context = attestOutboxWorkerHandlerContext({
    attemptNumber: 1,
    claimId: 'claim-1',
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: projection.writerModuleKey,
    deliveryId: 'delivery-1',
    domainEventId: 'event-1',
    legalEntityScope: 'forbidden',
    messageId: 'message-1',
    producerModuleKey: moduleId,
    tenantId,
    tenantSequenceNo: 1n,
    topic,
    workerKey,
  });
  const scope: OperationalScope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: '40000000-0000-4000-8000-000000000009',
      authContextRef: 'better-auth-session:registered-search-test',
      authMethod: 'session',
      principalId: '40000000-0000-4000-8000-000000000008',
      tenantId,
    })),
    correlationId: 'registered-search-test',
  };
  const unit = yield* Schema.decodeUnknownEffect(CoreSearchProjectionUnitSchema)({
    moduleId,
    projection,
    resourceType,
    tenantId,
  });
  const requiringUnit = yield* Schema.decodeUnknownEffect(CoreSearchProjectionUnitSchema)({
    moduleId,
    projection: { ...projection, sliceKey: requiringSlice },
    resourceType,
    tenantId,
  });

  const lexicalScopeInput = {
    actualLanguage: 'cs',
    consumer: 'commerce-search',
    storefrontId: 'store-one',
    tenantId,
  } as const;
  let lexicalScope = yield* Schema.decodeUnknownEffect(LexicalScopeSchema)(lexicalScopeInput);
  const switchStorefront = (switched: boolean) => {
    const storefrontId = switched ? 'store-two' : lexicalScopeInput.storefrontId;
    lexicalScope = Schema.decodeSync(LexicalScopeSchema)({ ...lexicalScopeInput, storefrontId });
  };
  const leadingInput = { ...profileInput, leadingTitle: true } as const;
  const fixtureProfile = yield* Schema.decodeEffect(CoreSearchStructuredProfileSchema)({
    ...(leadingTitle === true ? leadingInput : profileInput),
    roles: [
      connectorWords === true ? { ...profileInput.roles[0], connectorWords } : profileInput.roles[0],
      profileInput.roles[1],
    ],
  });
  const requiringProfile = yield* Schema.decodeEffect(CoreSearchStructuredProfileSchema)({
    ...profileInput,
    requiresPageEntries: true,
  });
  const slice = {
    lexicalScope: () => lexicalScope,
    profile: (of: typeof unit) => (of.projection.sliceKey === requiringSlice ? requiringProfile : fixtureProfile),
  };
  const registration: CoreSearchProjectionRegistration = {
    projectionKey: projection.projectionKey,
    sources: [{ moduleId, resourceType }],
    structured: facetDictionaryBinding === undefined ? slice : { ...slice, facetDictionaryBinding },
    validateCoverage: () => Effect.void,
    workers: [{ producerModuleKey: moduleId, topic, workerKey }],
    writerModuleKey: projection.writerModuleKey,
  };
  const registrations = [registration];
  const morphology = yield* Layer.build(czechMorphologyDictionaryLayer([CS_LEXICON_DATA_V1]));
  // The stores grant and check through the enrolled database identities, as each runtime host provides them.
  const database = Layer.merge(
    Layer.succeed(CoreDatabase, { executor }),
    Layer.succeed(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
  );
  const stores = Layer.merge(
    makeCoreSearchProjectionStoreLive(registrations),
    makeCoreSearchStructuredStoreLive(registrations),
  );
  yield* Layer.build(stores.pipe(Layer.provide(database)));
  const services = yield* Layer.build(
    stores.pipe(Layer.provide(Layer.merge(database, Layer.succeedContext(morphology)))),
  );
  const postgres = {
    projectionStore: Context.get(services, CoreSearchProjectionStore),
    structuredStore: Context.get(services, CoreSearchStructuredStore),
  };
  const memory = yield* makeInMemoryCoreSearchStructuredSearch(registrations).pipe(
    Effect.provideContext(morphology),
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
  );
  const product = (
    resourceId: string,
    title: string,
    structured: Partial<CoreSearchStructuredDocumentInput> = {},
    projectionVersion = '1',
  ) => ({
    archived: false,
    facets: [],
    metadata: [],
    projectionVersion,
    ref: { moduleId, resourceId, resourceType, tenantId },
    searchableText: [],
    sourceRevision: 'rev-1',
    structured: {
      codes: [],
      facets: [],
      fields: [{ role: 'title', text: title }],
      members: [],
      metrics: [],
      ...structured,
    },
    title,
  });
  const lexicalOf = (
    query: string,
    options: {
      readonly morphology?: boolean;
      readonly prefix?: boolean;
      readonly synonym?: boolean;
      readonly typo?: boolean;
    } = {},
  ) => {
    const [first = query, ...rest] = query.split(/\s+/u);
    return {
      query,
      request: {
        policy: {
          morphology: options.morphology === true ? { identity: identityInput, kind: 'enabled' } : { kind: 'disabled' },
          prefix: options.prefix ?? true,
          synonyms: options.synonym === true,
          typo: options.typo === true ? { exceptions: [], kind: 'enabled', long: 2, medium: 1 } : { kind: 'disabled' },
        },
        rules:
          options.synonym === true
            ? [
                {
                  active: true,
                  from: sofa,
                  kind: 'directed',
                  ref: 'rule-sofa-couch',
                  revision: '1',
                  scope: lexicalScopeInput,
                  to: [couch],
                },
                {
                  active: true,
                  from: couch,
                  kind: 'directed',
                  ref: 'rule-couch-seat',
                  revision: '1',
                  scope: lexicalScopeInput,
                  to: [seat],
                },
              ]
            : [],
        scope: lexicalScopeInput,
        slots: [slot(first, 0), ...rest.map((text, index) => slot(text, index + 1))],
      } satisfies LexicalRequestInput,
    };
  };
  const relevance: CoreSearchStructuredPageRequestInput['order'] = {
    adjustments: [],
    classWeights: { A: 1000, B: 300, C: 100, D: 10 },
    kind: 'relevance',
    priorities: CORE_SEARCH_TIER_MECHANISMS,
  };
  const requestOf = (
    overrides: Partial<CoreSearchStructuredPageRequestInput> = {},
  ): CoreSearchStructuredPageRequestInput => ({
    binding: 'configuration-1',
    counts: [],
    filters: [],
    include: { matchedMembers: 5, total: true },
    order: { kind: 'name' },
    pageSize: 20,
    profileFingerprint: coreSearchStructuredProfileFingerprint(fixtureProfile),
    unit,
    ...overrides,
  });

  return {
    admin,
    context,
    lexicalOf,
    memory,
    postgres,
    product,
    relevance,
    requestOf,
    /** A second unit whose profile `requiresPageEntries`: Core reads it only as a group beside `unit`'s page. */
    requiring: { profileFingerprint: coreSearchStructuredProfileFingerprint(requiringProfile), unit: requiringUnit },
    runtime,
    scope,
    switchStorefront,
    unit,
  };
});

export const structuredTestLayer = NodeCrypto.layer;

export type StructuredFixture = Effect.Success<ReturnType<typeof structuredFixture>>;
type Documents = readonly ReturnType<StructuredFixture['product']>[];
interface Fence {
  readonly active: string;
  readonly invalidation: string;
}
export const initialFence: Fence = { active: '0', invalidation: '0' };
export const generationOps = (
  { context, unit }: StructuredFixture,
  store: CoreSearchProjectionStoreService,
  generationKey: string,
  fence = initialFence,
) => {
  const expected = { expectedActiveRevision: fence.active, expectedInvalidationRevision: fence.invalidation };
  const coverage = { basis: 'owner-current' };
  return {
    activate: ({ digest, documentCount }: { readonly digest: string; readonly documentCount: number }) =>
      store.rebuildGeneration(
        {
          ...unit,
          ...expected,
          coverage,
          expectedDigest: digest,
          expectedDocumentCount: documentCount,
          generationKey,
          kind: 'activate',
        },
        context,
      ),
    begin: (rebuildVersion: string) =>
      store.rebuildGeneration({ ...unit, ...expected, generationKey, kind: 'begin', rebuildVersion }, context),
    checkpoint: () => store.checkpoint({ ...unit, ...expected, coverage }, context),
    stage: (documents: Documents) =>
      store.rebuildGeneration({ ...unit, documents, generationKey, kind: 'stage', page: 0 }, context),
  };
};

export const generationOne = '20000000-0000-4000-8000-000000000001';
export const generationTwo = '20000000-0000-4000-8000-000000000002';
export const generationThree = '20000000-0000-4000-8000-000000000003';

const seeded = (seed: number) => {
  let state = seed;
  return (max: number) => {
    state = (state * 1_664_525 + 1_013_904_223) % 2 ** 32;
    return Math.floor((state / 2 ** 32) * max);
  };
};
const term = (facet: string, value: string) => ({ facet, values: [{ kind: 'term', value }] }) as const;
export const color = 'color';
export const size = 'size';
export const blue = 'blue';
export const red = 'red';
export const stock = 'availability';
export const inStock = 'in-stock';
export const unknownId = 'unknown-price';
export const pinId = 'pin-couch';
export const exactId = 'exact-code';
export const directId = 'direct-sofa';
export const probe = 'SKU-TARGET';
export const availabilityId = 'availability-product';
const length = 'length';
const cm = 'cm';
const priceMetric = (value: string | null): CoreSearchStructuredDocumentInput['metrics'][number] => ({
  key: price,
  value: value === null ? { kind: 'unknown' } : { kind: 'known', value },
});
const member = (key: string, hue: string, fit: string, amount: string | null, width: number, available = true) =>
  ({
    facets: [
      term(color, hue),
      term(size, fit),
      term(stock, available ? inStock : 'sold-out'),
      { facet: length, values: [{ kind: 'number', unit: cm, value: String(width) }] },
    ],
    fields: [{ role: variantRole, text: `${hue} ${fit}` }],
    key,
    metrics: [priceMetric(amount)],
  }) as const;
const code = (target: string, value: string, state: 'current' | 'historical' = 'current') =>
  ({ kind: 'sku', state, target, value }) as const;
const phone = 'phone';
const medium = 'm';
const large = 'l';
const holder = 'Držák na stěnu';
export const behaviorCorpus = ({ product }: StructuredFixture): Documents => [
  product('coherent-one', 'Coherence One', {
    members: [member('m-red', red, medium, '100', 5), member('l-blue', blue, large, '200', 10)],
  }),
  product('coherent-two', 'Coherence Two', {
    members: [member('m-blue', blue, medium, '100', 5), member('l-red', red, large, '200', 10)],
  }),
  product(availabilityId, 'Availability', {
    members: [member('red-small', red, 's', '100', 5), member('blue-small', blue, 's', '500', 10, false)],
  }),
  product(exactId, 'Protected product', { codes: [code(exactId, probe)], metrics: [priceMetric('250')] }),
  product(pinId, couch, { metrics: [priceMetric('200')] }),
  product(directId, sofa, { metrics: [priceMetric('100')] }),
  product(unknownId, seat, { metrics: [priceMetric(null)] }),
];

export const seededCorpus = ({ product }: StructuredFixture, seed: number): Documents => {
  const draw = seeded(seed);
  const words = [holder, 'Polička na zeď', phone, couch, sofa, 'Televizor', 'Stěna'];
  return Array.from({ length: 28 }, (_, index) => {
    const id = `seed-${index}`;
    const word = words[draw(words.length)] ?? phone;
    return product(id, `${word} Model ${index % 7}`, {
      codes: [code(id, `NEW-${index}`), code(id, `OLD-${index}`, 'historical')],
      facets: [
        {
          facet: 'category',
          values: [
            { kind: 'term', value: 'home' },
            { kind: 'term', value: 'home/walls' },
          ],
        },
      ],
      members: Array.from({ length: 1 + draw(3) }, (_unused, ordinal) =>
        member(
          `${id}-${ordinal}`,
          draw(2) === 0 ? red : blue,
          draw(2) === 0 ? medium : large,
          draw(4) === 0 ? null : String(50 + draw(500)),
          1 + draw(20),
        ),
      ),
    });
  });
};

/** Words of the segmented product: query words among filler, so a long vector holds them in several segments. */
const LONG_WORDS = ['polička', 'deska', 'rám', 'noha', 'šroub', 'lak', 'hrana', 'kout', 'lišta', 'police', 'skříň'];
const LONG_VALUE_WORDS = 1500;
const LONG_VALUES = 7;
/** One value of long text: filler, with `inserted` placed at `at` positions. */
const longValue = (seed: number, inserted: string): string =>
  Array.from({ length: LONG_VALUE_WORDS }, (_, index) =>
    index % 400 === 399 ? inserted : (LONG_WORDS[(seed + index * 7) % LONG_WORDS.length] ?? 'deska'),
  ).join(' ');

/**
 * A product and a member whose texts exceed one vector: their full, short and member vectors are
 * stored as segments, and the query words of `seededRequests` occur in several of them.
 */
export const segmentedCorpus = ({ product }: StructuredFixture): Documents => [
  product('seed-long', `${holder} dlouhý`, {
    fields: [
      { role: 'title', text: `${holder} dlouhý` },
      ...Array.from({ length: LONG_VALUES }, (_, value) => ({
        role: 'title',
        text: longValue(value, value % 2 === 0 ? 'Držák na stěnu' : `${phone} stěna`),
      })),
    ],
    members: [
      {
        ...member('seed-long-0', red, medium, '120', 7),
        fields: Array.from({ length: LONG_VALUES }, (_, value) => ({
          role: variantRole,
          text: longValue(value + 3, value % 3 === 0 ? `${red} stěny` : phone),
        })),
      },
      member('seed-long-1', blue, large, '80', 9),
    ],
  }),
];

type Request = CoreSearchStructuredPageRequestInput;
export const filterTerm = (facet: string, value: string) => ({ facet, kind: 'terms', values: [value] }) as const;
export const priceOrder = (direction: 'asc' | 'desc', members: 'all' | 'matching') =>
  ({ direction, kind: 'metric', members, metric: price }) as const;
export const behaviorRequests = ({ lexicalOf, relevance, requestOf }: StructuredFixture) => ({
  coherence: requestOf({
    counts: [{ facet: size, kind: 'terms', limit: 10 }],
    filters: [filterTerm(size, medium), filterTerm(color, red)],
  }),
  crossMember: requestOf({ filters: [filterTerm(color, blue), filterTerm(size, large)] }),
  pin: requestOf({
    codes: { compatibility: 'strict', prefix: false, probes: [probe] },
    lexical: lexicalOf(sofa, { synonym: true }),
    order: { ...relevance, adjustments: [{ kind: 'pin', order: 0, resourceId: pinId }] },
  }),
});
export const seededRequests = (
  { lexicalOf, relevance, requestOf }: StructuredFixture,
  seed: number,
): readonly Request[] => {
  const draw = seeded(seed);
  const queries = [
    lexicalOf('sten drzak'),
    lexicalOf('stěna', { morphology: true, prefix: false }),
    lexicalOf('phnoe', { prefix: false, typo: true }),
    lexicalOf(sofa, { synonym: true }),
  ];
  return Array.from({ length: 24 }, (_, index) => {
    const lexical = queries[index % (queries.length + 1)];
    const members = index % 2 === 0 ? 'all' : 'matching';
    const direction = draw(2) === 0 ? 'asc' : 'desc';
    const codes =
      index % 3 === 0
        ? ({ compatibility: 'strict', prefix: false, probes: [`NEW-${index}`, `OLD-${index}`] } as const)
        : undefined;
    const filters: Request['filters'] = [
      ...(index % 3 === 1 ? [filterTerm(color, draw(2) === 0 ? red : blue)] : []),
      ...(index % 4 === 1
        ? [{ facet: length, kind: 'range', min: { inclusive: true, value: '5' }, unit: cm } as const]
        : []),
      ...(index % 5 === 1
        ? [{ kind: 'metric-range', max: { inclusive: true, value: '200' }, members, metric: price } as const]
        : []),
    ];
    let order: Request['order'] = { direction, kind: 'name' };
    if (index % 3 === 0 && (lexical !== undefined || codes !== undefined)) {
      order = {
        ...relevance,
        adjustments: [{ amount: 25, kind: 'boost', selector: { kind: 'resources', resourceIds: [`seed-${index}`] } }],
      };
    } else if (index % 3 === 1) {
      order = priceOrder(direction, members);
    }
    let request = requestOf({
      counts: [
        { facet: size, kind: 'terms', limit: 10 },
        { buckets: ['5', '10'], facet: length, kind: 'range', unit: cm },
        { buckets: ['100', '200'], kind: 'metric-range', members, metric: price },
      ],
      filters,
      order,
      pageSize: 1 + draw(5),
    });
    if (codes !== undefined) {
      request = { ...request, codes };
    }
    if (lexical !== undefined) {
      request = { ...request, lexical };
    }
    return request;
  });
};
