#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { performance } from 'node:perf_hooks';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
// The constructors come through the package exports, as Commerce Search's own read composition imports them.
import { defineDatabaseIdentityEnrollment, makeDatabaseIdentityEnrollmentLive } from '@app/core-runtime';
import { CoreDatabase, DATABASE_POOLS, makeCoreDatabase } from '@app/core-runtime/db/client';
import { makeCoreSearchProjectionStoreLive } from '@app/core-runtime/outbox/worker';
import { makeCoreSearchStructuredStoreLive } from '@app/core-runtime/search/structured/live';
import { sql } from 'drizzle-orm';
import { Console, Context, Duration, Effect, FileSystem, Layer, Option, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';

import { TenantIdSchema } from '../../../packages/core-runtime/src/access/ids.ts';
import { TrustedPrincipalContextSchema } from '../../../packages/core-runtime/src/actions/principal-context.ts';
import { loadDatabaseConnectionPair } from '../../../packages/core-runtime/src/db/config.ts';
import type { OperationalScope } from '../../../packages/core-runtime/src/operations/context.ts';
import { attestOutboxWorkerHandlerContext } from '../../../packages/core-runtime/src/outbox/definition.ts';
import { LexicalScopeSchema } from '../../../packages/core-runtime/src/search/lexical/contracts.ts';
import type { LexicalRequestInput } from '../../../packages/core-runtime/src/search/lexical/contracts.ts';
import {
  CS_MORPHOLOGY_ANALYZER_ID,
  CS_MORPHOLOGY_ANALYZER_VERSION,
  CS_MORPHOLOGY_DICTIONARY_ID,
} from '../../../packages/core-runtime/src/search/lexical/morphology/cs-lexicon.ts';
import {
  CS_LEXICON_DATA_VERSIONS,
  CzechMorphologyDictionaryLive,
} from '../../../packages/core-runtime/src/search/lexical/morphology/live.ts';
import { CoreSearchProjectionStore } from '../../../packages/core-runtime/src/search/projection-store.ts';
import type { CoreSearchProjectionRegistration } from '../../../packages/core-runtime/src/search/projection.ts';
import {
  CORE_SEARCH_TIER_MECHANISMS,
  CoreSearchProjectionUnitSchema,
  CoreSearchStructuredProfileSchema,
  CoreSearchStructuredStore,
  coreSearchStructuredProfileFingerprint,
} from '../../../packages/core-runtime/src/search/structured/contracts.ts';
import type { CoreSearchStructuredPageRequestInput } from '../../../packages/core-runtime/src/search/structured/contracts.ts';
import { installSearchTestAuthority } from '../../../packages/core-runtime/tests/support/search-authority.ts';
import {
  LAUNCH_FACETS,
  LAUNCH_IN_STOCK,
  LAUNCH_PROFILE,
  LAUNCH_RESULT_PAGE,
  LAUNCH_SOLD_OUT,
  LAUNCH_SUGGESTION_PAGE,
  judgeLaunchAnswer,
  launchPage,
  launchPageCount,
  launchPopulation,
  launchQuestions,
  launchSchedule,
} from './launch-corpus.mts';
import type { LaunchProduct, LaunchQuestion, LaunchScale } from './launch-corpus.mts';
import { launchMarkdown, launchVerdict } from './launch-report.mts';
import type { LaunchAttempt, LaunchGenerationCheck, LaunchWindow } from './launch-report.mts';
import type { AttemptOutcome } from './measure.mts';

/*
 * The launch-size search benchmark a CI runner can run (#1708 H5, #1701 G5, #1623 A3), opt-in through
 * `.github/workflows/search-launch-benchmark.yml`. It needs only a disposable, migrated PostgreSQL:
 *
 * - `build` stages the H-PERFORMANCE B corpus (`launch-corpus.mts`: 100,000 Products, 500,000 Variants, 1,000,000
 *   codes) into Core Search as one structured generation, page by page, activates it, then rebuilds it as a second
 *   generation that replaces the first: Core's real begin/stage/activate path, the one Commerce Search's projection
 *   runner drives. After each activation it counts the active generation's entries, members and codes and asks Core
 *   for the total of a browse of the unit: every count must equal the corpus, or the rebuild silently truncated.
 *   The superseded generation is then retired, as the projection runner retires it, and the statistics refreshed,
 *   as autovacuum would after such a load. It writes the tenant and the checks to `--state`.
 * - Between the phases the workflow restarts PostgreSQL and drops the runner's page cache.
 * - `measure` opens a new pool sized exactly as production's `searchRequest` pool and reads the active generation
 *   at 50 in flight: suggestions (word prefix, 5 hits), full search (words or an exact SKU/GTIN, relevance, 24 hits,
 *   total) and filtered listing (Category and availability, optional words, four prospective counts, total). The
 *   first window is the cold one; later windows are warm. Each answer is judged against the corpus oracle, so a
 *   wrong total is a failure, never a fast answer. No retries, no warm-up, no answer cache.
 *
 * What it is not: the D24 boundary. No Storefront API edge, owner reads, authorization or network are on this path,
 * and the runner is not production hardware. The summary says so; the DEV job (`run.mts`) stays the acceptance run.
 * The target database must be disposable: the benchmark tenant is left in place for the measure phase.
 */

class LaunchBenchmarkError extends Schema.TaggedError<LaunchBenchmarkError>()('LaunchBenchmarkError', {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason;
  }
}
const failed = (reason: string) => () => new LaunchBenchmarkError({ reason });

const STAGE_PAGE = 250;
const PROJECTION = {
  projectionKey: 'bench.launch-products',
  sliceKey: 'launch/cs',
  writerModuleKey: 'bench.launch-search',
} as const;
const MODULE_ID = 'bench.catalog';
const RESOURCE_TYPE = 'bench.catalog.product';
const TOPIC = 'bench.catalog.changed.v1';
const WORKER_KEY = 'bench.launch-search.project-products';
const TITLE_ROLE = 'title';
const VARIANT_ROLE = 'variant-label';
const GENERATIONS = [
  { generationKey: '30000000-0000-4000-8000-000000000001', label: 'first build', rebuildVersion: '1' },
  { generationKey: '30000000-0000-4000-8000-000000000002', label: 'replace rebuild', rebuildVersion: '2' },
] as const;
const [oldestCsLexicon, ...newerCsLexicons] = CS_LEXICON_DATA_VERSIONS;
const currentCsLexicon = newerCsLexicons.at(-1) ?? oldestCsLexicon;
const morphologyIdentity = {
  analyzerId: CS_MORPHOLOGY_ANALYZER_ID,
  analyzerVersion: CS_MORPHOLOGY_ANALYZER_VERSION,
  dictionaryId: CS_MORPHOLOGY_DICTIONARY_ID,
  dictionaryVersion: currentCsLexicon.dataVersion,
};

/** The registration, unit, scopes and request builders of the benchmark tenant; the same in both phases. */
export const launchSetup = Effect.fn('SearchLaunch.setup')(function* launchSetup(tenantId: string) {
  const unit = yield* Schema.decodeUnknownEffect(CoreSearchProjectionUnitSchema)({
    moduleId: MODULE_ID,
    projection: PROJECTION,
    resourceType: RESOURCE_TYPE,
    tenantId,
  });
  const lexicalScopeInput = {
    actualLanguage: 'cs',
    consumer: 'commerce-search',
    storefrontId: 'launch',
    tenantId,
  } as const;
  const lexicalScope = yield* Schema.decodeUnknownEffect(LexicalScopeSchema)(lexicalScopeInput);
  // Shaped like Commerce Search's Czech Product profile: a typo-tolerant title and an exact Variant label.
  const profile = yield* Schema.decodeUnknownEffect(CoreSearchStructuredProfileSchema)({
    analyzer: { identity: morphologyIdentity, kind: 'morphology' },
    exactTitle: true,
    formatVersion: 2,
    language: 'cs',
    metrics: [LAUNCH_FACETS.price],
    roles: [
      { key: TITLE_ROLE, typo: true, weightClass: 'A' },
      { key: VARIANT_ROLE, typo: false, weightClass: 'C' },
    ],
  });
  const registration: CoreSearchProjectionRegistration = {
    projectionKey: PROJECTION.projectionKey,
    sources: [{ moduleId: MODULE_ID, resourceType: RESOURCE_TYPE }],
    structured: { lexicalScope: () => lexicalScope, profile: () => profile },
    validateCoverage: () => Effect.void,
    workers: [{ producerModuleKey: MODULE_ID, topic: TOPIC, workerKey: WORKER_KEY }],
    writerModuleKey: PROJECTION.writerModuleKey,
  };
  const context = attestOutboxWorkerHandlerContext({
    attemptNumber: 1,
    claimId: 'launch-claim',
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: PROJECTION.writerModuleKey,
    deliveryId: 'launch-delivery',
    domainEventId: 'launch-event',
    legalEntityScope: 'forbidden',
    messageId: 'launch-message',
    producerModuleKey: MODULE_ID,
    tenantId,
    tenantSequenceNo: 1n,
    topic: TOPIC,
    workerKey: WORKER_KEY,
  });
  const scope: OperationalScope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: '40000000-0000-4000-8000-000000000019',
      authContextRef: 'better-auth-session:search-launch-benchmark',
      authMethod: 'session',
      principalId: '40000000-0000-4000-8000-000000000018',
      tenantId,
    })),
    correlationId: 'search-launch-benchmark',
  };
  return {
    context,
    lexicalScopeInput,
    profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
    registrations: [registration],
    scope,
    unit,
  };
});
type LaunchSetup = Effect.Success<ReturnType<typeof launchSetup>>;

/** Core's projection and structured stores over one database, with the Czech morphology dictionary. */
const launchStores = Effect.fn('SearchLaunch.stores')(function* launchStores(
  database: CoreDatabase['Service'],
  setup: LaunchSetup,
) {
  const morphology = yield* Layer.build(CzechMorphologyDictionaryLive);
  const services = yield* Layer.build(
    Layer.merge(
      makeCoreSearchProjectionStoreLive(setup.registrations),
      makeCoreSearchStructuredStoreLive(setup.registrations),
    ).pipe(Layer.provide(Layer.merge(Layer.succeed(CoreDatabase, database), Layer.succeedContext(morphology)))),
  );
  return {
    projection: Context.get(services, CoreSearchProjectionStore),
    structured: Context.get(services, CoreSearchStructuredStore),
  };
});
type LaunchStores = Effect.Success<ReturnType<typeof launchStores>>;

const term = (facet: string, value: string) => ({ facet, values: [{ kind: 'term' as const, value }] as const });

/** One corpus Product as the Core projection document Commerce Search would stage for it. */
export const documentOf = ({ tenantId }: { readonly tenantId: string }, product: LaunchProduct) => ({
  archived: false,
  facets: [],
  metadata: [],
  projectionVersion: '1',
  ref: { moduleId: MODULE_ID, resourceId: product.id, resourceType: RESOURCE_TYPE, tenantId },
  searchableText: [],
  sourceRevision: 'rev-1',
  structured: {
    codes: product.variants.flatMap(({ gtin, key, sku }) => [
      { kind: 'sku', member: key, state: 'current' as const, target: key, value: sku },
      { kind: 'gtin', member: key, state: 'current' as const, target: key, value: gtin },
    ]),
    facets: [
      { facet: LAUNCH_FACETS.category, values: product.categories.map((value) => ({ kind: 'term' as const, value })) },
    ],
    fields: [{ role: TITLE_ROLE, text: product.title }],
    members: product.variants.map((variant) => ({
      facets: [
        term(LAUNCH_FACETS.size, variant.size),
        term(LAUNCH_FACETS.colour, variant.colour),
        term(LAUNCH_FACETS.availability, variant.available ? LAUNCH_IN_STOCK : LAUNCH_SOLD_OUT),
      ],
      fields: [{ role: VARIANT_ROLE, text: `${variant.colour} ${variant.size}` }],
      key: variant.key,
      metrics: [{ key: LAUNCH_FACETS.price, value: { kind: 'known' as const, value: String(variant.price) } }],
    })),
    metrics: [],
  },
  title: product.title,
});

const countRow = Schema.Struct({ codes: Schema.Number, products: Schema.Number, variants: Schema.Number });

/** Rows of one generation, counted as the administrator, beside Core's own total of a browse of the unit. */
const countGeneration = Effect.fn('SearchLaunch.countGeneration')(function* countGeneration(
  admin: CoreDatabase['Service'],
  stores: LaunchStores,
  setup: LaunchSetup,
  generationKey: string,
) {
  const rows = yield* admin.executor
    .execute(
      sql`select
        (select count(*) from core.search_structured_entries e where e.tenant_id = s.tenant_id and e.scope_id = s.scope_id)::int as products,
        (select count(*) from core.search_structured_members m where m.tenant_id = s.tenant_id and m.scope_id = s.scope_id)::int as variants,
        (select count(*) from core.search_structured_codes c where c.tenant_id = s.tenant_id and c.scope_id = s.scope_id)::int as codes
      from core.search_structured_scopes s
      where s.tenant_id = ${setup.unit.tenantId}::uuid and s.projection_key = ${PROJECTION.projectionKey}
        and s.slice_key = ${PROJECTION.sliceKey} and s.generation_key = ${generationKey}`,
      'objects',
    )
    .pipe(Effect.mapError(failed(`the rows of generation ${generationKey} cannot be counted`)));
  const [counted] = yield* Schema.decodeUnknownEffect(Schema.Array(countRow))(rows).pipe(
    Effect.mapError(failed(`generation ${generationKey} has no structured scope`)),
  );
  const browse = yield* stores.structured
    .queryPage(
      {
        binding: 'launch-configuration',
        counts: [],
        filters: [],
        include: { matchedMembers: 0, total: true },
        order: { direction: 'asc', kind: 'name' },
        pageSize: 1,
        profileFingerprint: setup.profileFingerprint,
        unit: setup.unit,
      },
      setup.scope,
    )
    .pipe(Effect.mapError(failed('Core refused the browse of the active generation')));
  if (browse.total === undefined) {
    return yield* new LaunchBenchmarkError({ reason: 'Core answered the browse without its total' });
  }
  return { counted: counted ?? { codes: 0, products: 0, variants: 0 }, engineTotal: browse.total };
});

/**
 * One Core Search write under a freshly installed composition authority. Core admits a worker write only while that
 * authority is unexpired, and the fixture's lease lasts an hour, less than staging a launch-size generation can take on
 * a runner; so every transaction takes its own lease, as every delivery of the projection runner is admitted anew.
 */
const underAuthority = <A, E, R>(write: Effect.Effect<A, E, R>) =>
  Effect.scoped(installSearchTestAuthority().pipe(Effect.andThen(write)));

/** Begin, stage every page and activate one generation; then count it. */
const buildGeneration = Effect.fn('SearchLaunch.buildGeneration')(function* buildGeneration(
  admin: CoreDatabase['Service'],
  stores: LaunchStores,
  setup: LaunchSetup,
  scale: LaunchScale,
  generation: (typeof GENERATIONS)[number],
  activeRevision: string,
) {
  const { context, unit } = setup;
  const fence = { expectedActiveRevision: activeRevision, expectedInvalidationRevision: '0' };
  const { generationKey } = generation;
  const pages = launchPageCount(scale, STAGE_PAGE);
  const started = performance.now();
  yield* underAuthority(
    stores.projection
      .rebuildGeneration(
        {
          ...unit,
          ...fence,
          expectedDocumentCount: scale.products,
          generationKey,
          kind: 'begin',
          rebuildVersion: generation.rebuildVersion,
        },
        context,
      )
      .pipe(Effect.mapError(failed(`Core refused to begin the ${generation.label}`))),
  );
  let last: { readonly activeRevision: string; readonly digest: string; readonly documentCount: number } | null = null;
  for (let page = 0; page < pages; page += 1) {
    last = yield* underAuthority(
      stores.projection
        .rebuildGeneration(
          {
            ...unit,
            documents: launchPage(scale, page, STAGE_PAGE).map((product) => documentOf(unit, product)),
            generationKey,
            kind: 'stage',
            page,
          },
          context,
        )
        .pipe(Effect.mapError(failed(`Core refused page ${String(page)} of the ${generation.label}`))),
    );
    if (page % 40 === 39) {
      yield* Console.log(
        `${generation.label}: ${String(page + 1)}/${String(pages)} pages in ${((performance.now() - started) / 1000).toFixed(0)} s`,
      );
    }
  }
  if (last === null) {
    return yield* new LaunchBenchmarkError({ reason: 'the corpus is empty' });
  }
  const activated = yield* underAuthority(
    stores.projection
      .rebuildGeneration(
        {
          ...unit,
          ...fence,
          coverage: { basis: 'owner-current' },
          expectedDigest: last.digest,
          expectedDocumentCount: last.documentCount,
          generationKey,
          kind: 'activate',
        },
        context,
      )
      .pipe(Effect.mapError(failed(`Core refused to activate the ${generation.label}`))),
  );
  const durationMs = performance.now() - started;
  const { counted, engineTotal } = yield* countGeneration(admin, stores, setup, generationKey);
  return {
    activeRevision: activated.activeRevision,
    check: { ...counted, durationMs, engineTotal, label: generation.label, pages } satisfies LaunchGenerationCheck,
  };
});

/** Deletes the replaced generation in Core's bounded batches, then refreshes the planner statistics. */
const retireSuperseded = Effect.fn('SearchLaunch.retireSuperseded')(function* retireSuperseded(
  admin: CoreDatabase['Service'],
  stores: LaunchStores,
  setup: LaunchSetup,
) {
  let retired = 0;
  let done = false;
  while (!done) {
    const batch = yield* underAuthority(
      stores.structured
        .retireGenerations({ maxRows: 10_000, unit: setup.unit }, setup.context)
        .pipe(Effect.mapError(failed('Core refused to retire the replaced generation'))),
    );
    retired += batch.deletedRows;
    ({ done } = batch);
  }
  yield* admin.executor
    .execute(sql`analyze`, 'objects')
    .pipe(Effect.mapError(failed('the planner statistics cannot be refreshed')));
  yield* Console.log(`retired ${String(retired)} rows of the replaced generation; statistics refreshed`);
});

const GenerationCheckSchema = Schema.Struct({
  codes: Schema.Number,
  durationMs: Schema.Number,
  engineTotal: Schema.Number,
  label: Schema.String,
  pages: Schema.Number,
  products: Schema.Number,
  variants: Schema.Number,
});
const LaunchStateSchema = Schema.fromJsonString(
  Schema.Struct({
    checks: Schema.Array(GenerationCheckSchema),
    kind: Schema.Literal('ontos.search-launch.state'),
    products: Schema.Int,
    tenantId: TenantIdSchema,
    variantsPerProduct: Schema.Int,
  }),
);

interface LaunchOptions {
  readonly attempts: number;
  readonly inFlight: number;
  readonly phase: 'build' | 'measure';
  readonly products: number;
  readonly reportPath: Option.Option<string>;
  readonly sha: string;
  readonly statePath: string;
  readonly summaryPath: Option.Option<string>;
  readonly timeoutMs: number;
  readonly variantsPerProduct: number;
  readonly windows: number;
}

const openDatabase = (pool: (typeof DATABASE_POOLS)[keyof typeof DATABASE_POOLS], identity: 'admin' | 'runtime') =>
  loadDatabaseConnectionPair().pipe(
    Effect.mapError(failed('DATABASE_URL and DATABASE_ADMIN_URL must name the disposable benchmark database')),
    Effect.flatMap((connections) => makeCoreDatabase(connections[identity], pool)),
    Effect.mapError(failed(`the ${identity} database pool cannot be opened`)),
  );

const runBuild = Effect.fn('SearchLaunch.build')(function* runBuild(options: LaunchOptions) {
  const fs = yield* FileSystem.FileSystem;
  const scale = { products: options.products, variantsPerProduct: options.variantsPerProduct };
  const admin = yield* openDatabase(DATABASE_POOLS.operator, 'admin');
  const writer = yield* openDatabase(DATABASE_POOLS.worker, 'runtime');
  const tenantId = yield* Schema.decodeUnknownEffect(TenantIdSchema)(randomUUID());
  const slug = `search-launch-${tenantId}`;
  yield* admin.executor
    .execute(
      sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
          values (${tenantId}::uuid, ${slug}, 'Search launch benchmark', 'active', 'cs')`,
      'objects',
    )
    .pipe(Effect.mapError(failed('the benchmark tenant cannot be created')));
  const setup = yield* launchSetup(tenantId);
  const stores = yield* launchStores(writer, setup);
  const checks: LaunchGenerationCheck[] = [];
  let activeRevision = '0';
  for (const generation of GENERATIONS) {
    const built = yield* buildGeneration(admin, stores, setup, scale, generation, activeRevision);
    ({ activeRevision } = built);
    checks.push(built.check);
    yield* Console.log(
      `${generation.label}: ${String(built.check.products)} Products, ${String(built.check.variants)} Variants, ${String(built.check.codes)} codes, engine total ${String(built.check.engineTotal)}, ${(built.check.durationMs / 1000).toFixed(0)} s`,
    );
  }
  yield* retireSuperseded(admin, stores, setup);
  const state = yield* Schema.encodeEffect(LaunchStateSchema)({
    checks,
    kind: 'ontos.search-launch.state',
    products: scale.products,
    tenantId,
    variantsPerProduct: scale.variantsPerProduct,
  });
  yield* fs.writeFileString(options.statePath, `${state}\n`);
});

const slot = (word: string, index: number) => ({
  alternatives: [{ kind: 'token' as const, text: word }] as const,
  id: `slot-${String(index)}`,
});

const lexicalOf = (setup: LaunchSetup, text: string, prefix: boolean) => {
  const [first = text, ...rest] = text.split(/\s+/u);
  return {
    query: text,
    request: {
      // Commerce Search's Czech default: morphology, word prefix and bounded typo tolerance, no synonym rule.
      policy: {
        morphology: { identity: morphologyIdentity, kind: 'enabled' },
        prefix,
        synonyms: false,
        typo: { exceptions: [], kind: 'enabled', long: 2, medium: 1 },
      },
      rules: [],
      scope: setup.lexicalScopeInput,
      slots: [slot(first, 0), ...rest.map((word, index) => slot(word, index + 1))],
    } satisfies LexicalRequestInput,
  };
};

const relevance: CoreSearchStructuredPageRequestInput['order'] = {
  adjustments: [],
  classWeights: { A: 1000, B: 300, C: 100, D: 10 },
  kind: 'relevance',
  priorities: CORE_SEARCH_TIER_MECHANISMS,
};

/** The Core read one question asks, as Commerce Search compiles it (`commerce-search/src/query/core-query.ts`). */
export const launchRequest = (setup: LaunchSetup, question: LaunchQuestion): CoreSearchStructuredPageRequestInput => {
  const base = {
    binding: 'launch-configuration',
    counts: [],
    filters: [],
    profileFingerprint: setup.profileFingerprint,
    unit: setup.unit,
  };
  if (question.operation === 'suggestions') {
    return {
      ...base,
      include: { matchedMembers: 0, total: false },
      lexical: lexicalOf(setup, question.text ?? '', true),
      order: relevance,
      pageSize: LAUNCH_SUGGESTION_PAGE,
    };
  }
  if (question.operation === 'full') {
    const request: CoreSearchStructuredPageRequestInput = {
      ...base,
      include: { matchedMembers: 5, total: true },
      order: relevance,
      pageSize: LAUNCH_RESULT_PAGE,
    };
    return question.code === undefined
      ? { ...request, lexical: lexicalOf(setup, question.text ?? '', true) }
      : { ...request, codes: { compatibility: 'strict', prefix: false, probes: [question.code] } };
  }
  const listing: CoreSearchStructuredPageRequestInput = {
    ...base,
    counts: [
      { facet: LAUNCH_FACETS.category, kind: 'terms', limit: 20 },
      { facet: LAUNCH_FACETS.size, kind: 'terms', limit: 10 },
      { facet: LAUNCH_FACETS.colour, kind: 'terms', limit: 10 },
      { buckets: ['500', '1000', '2000'], kind: 'metric-range', members: 'matching', metric: LAUNCH_FACETS.price },
    ],
    filters: [
      { facet: LAUNCH_FACETS.category, kind: 'terms', values: [question.category ?? ''] },
      ...(question.availableOnly
        ? [{ facet: LAUNCH_FACETS.availability, kind: 'terms' as const, values: [LAUNCH_IN_STOCK] as const }]
        : []),
    ],
    include: { matchedMembers: 5, total: true },
    order: { direction: 'asc', kind: 'name' },
    pageSize: LAUNCH_RESULT_PAGE,
  };
  return question.text === undefined
    ? listing
    : { ...listing, lexical: lexicalOf(setup, question.text, true), order: relevance };
};

const attempt = (
  stores: LaunchStores,
  setup: LaunchSetup,
  timeout: Duration.Duration,
  question: LaunchQuestion,
  request: CoreSearchStructuredPageRequestInput,
  window: number,
) =>
  Effect.gen(function* timedAttempt() {
    const started = performance.now();
    const outcome: AttemptOutcome = yield* stores.structured.queryPage(request, setup.scope).pipe(
      Effect.timeoutOption(timeout),
      Effect.map((answered): AttemptOutcome => {
        if (Option.isNone(answered)) {
          return { kind: 'timeout' };
        }
        const reason = judgeLaunchAnswer(question, {
          hits: answered.value.hits.length,
          total: answered.value.total ?? null,
        });
        return reason === null ? { kind: 'answered' } : { kind: 'wrong-answer', reason };
      }),
      Effect.catch((error) => Effect.succeed<AttemptOutcome>({ kind: 'transport', reason: error._tag })),
    );
    return {
      elapsedMs: performance.now() - started,
      operation: question.operation,
      outcome,
      questionId: question.id,
      window,
    } satisfies LaunchAttempt;
  });

const runMeasure = Effect.fn('SearchLaunch.measure')(function* runMeasure(options: LaunchOptions) {
  const fs = yield* FileSystem.FileSystem;
  const state = yield* fs
    .readFileString(options.statePath)
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(LaunchStateSchema)),
      Effect.mapError(failed('the build phase left no readable state; run --phase build first')),
    );
  const scale = { products: state.products, variantsPerProduct: state.variantsPerProduct };
  const setup = yield* launchSetup(state.tenantId);
  const questions = launchQuestions(scale);
  const requests = new Map(questions.map((question) => [question.id, launchRequest(setup, question)] as const));
  const schedule = launchSchedule(questions, options.attempts);
  // A new pool after the restart: its connections, PostgreSQL's buffers and the page cache all start cold.
  const reader = yield* openDatabase(DATABASE_POOLS.searchRequest, 'runtime');
  const stores = yield* launchStores(reader, setup);
  const timeout = Duration.millis(options.timeoutMs);
  const attempts: LaunchAttempt[] = [];
  const windows: LaunchWindow[] = [];
  for (let window = 0; window < options.windows; window += 1) {
    const started = performance.now();
    const answered = yield* Effect.forEach(
      schedule,
      (question) => {
        const request = requests.get(question.id);
        return request === undefined
          ? Effect.fail(new LaunchBenchmarkError({ reason: `no request for ${question.id}` }))
          : attempt(stores, setup, timeout, question, request, window);
      },
      { concurrency: options.inFlight },
    );
    const elapsedMs = performance.now() - started;
    attempts.push(...answered);
    windows.push({ elapsedMs, window });
    yield* Console.log(
      `window ${String(window + 1)}: ${String(answered.length)} attempts in ${(elapsedMs / 1000).toFixed(1)} s, ${String(answered.filter(({ outcome }) => outcome.kind !== 'answered').length)} failed`,
    );
  }
  const versions = yield* reader.executor
    .execute(sql`select current_setting('server_version') as version`, 'objects')
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ version: Schema.String })))),
      Effect.mapError(failed('the PostgreSQL version cannot be read')),
    );
  const [cpu] = os.cpus();
  const expected = launchPopulation(scale);
  const environment = {
    cpuModel: cpu?.model.trim() ?? 'unknown CPU',
    cpus: os.cpus().length,
    inFlight: options.inFlight,
    memoryGiB: os.totalmem() / 1024 ** 3,
    pool: { maxConnections: DATABASE_POOLS.searchRequest.maxConnections, name: DATABASE_POOLS.searchRequest.name },
    postgres: `PostgreSQL ${versions[0]?.version ?? 'unknown'}`,
    sha: options.sha,
  };
  const markdown = launchMarkdown({ attempts, checks: state.checks, environment, expected, windows });
  if (Option.isSome(options.summaryPath)) {
    yield* fs.writeFileString(options.summaryPath.value, `${markdown}\n`, { flag: 'a' });
  }
  if (Option.isSome(options.reportPath)) {
    const report = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
      attempts,
      checks: state.checks,
      environment,
      expected,
      kind: 'ontos.search-launch.report',
      verdict: launchVerdict(expected, state.checks, attempts),
      windows,
    });
    yield* fs.writeFileString(options.reportPath.value, `${report}\n`);
  }
  yield* Console.log(markdown);
  if (launchVerdict(expected, state.checks, attempts) === 'FAIL') {
    return yield* new LaunchBenchmarkError({ reason: 'a rebuild count differs or an attempt failed; see the summary' });
  }
  return yield* Console.log('every rebuild count matched and every attempt was answered correctly');
});

const positive = (name: string, fallback: number) =>
  Flag.Int(name).pipe(
    Flag.withDefault(fallback),
    Flag.filterMap(
      (value) => (value > 0 ? Option.some(value) : Option.none()),
      () => `--${name} must be positive`,
    ),
  );

const cli = Command.make(
  'search-launch',
  {
    attempts: positive('attempts', 1000).pipe(
      Flag.withDescription('Attempts of each operation per window (suggestions, full search, listing)'),
    ),
    inFlight: positive('in-flight', 50),
    phase: Flag.Literals('phase', ['build', 'measure']).pipe(
      Flag.withDescription('build: stage, activate, rebuild and count; measure: the load windows'),
    ),
    products: positive('products', LAUNCH_PROFILE.products),
    reportPath: Flag.String('report').pipe(Flag.optional, Flag.withDescription('Where the JSON report is written')),
    sha: Flag.String('sha').pipe(Flag.withDefault('unknown'), Flag.withDescription('The measured commit')),
    statePath: Flag.String('state').pipe(Flag.withDescription('The state file the build writes and measure reads')),
    summaryPath: Flag.String('summary').pipe(
      Flag.optional,
      Flag.withDescription('A Markdown file the summary is appended to, such as GITHUB_STEP_SUMMARY'),
    ),
    timeoutMs: positive('timeout-ms', 10_000),
    variantsPerProduct: positive('variants-per-product', LAUNCH_PROFILE.variantsPerProduct),
    windows: positive('windows', 3).pipe(Flag.withDescription('Load windows; the first is the cold one')),
  },
  (options) =>
    Effect.scoped(options.phase === 'build' ? runBuild(options) : runMeasure(options)).pipe(
      Effect.tapError((failure) => Console.error(`Search launch benchmark: ${failure.message}`)),
    ),
);

if (import.meta.main) {
  NodeRuntime.runMain(
    Command.run(cli, { version: '1.0.0' }).pipe(
      Effect.provide(
        Layer.merge(NodeServices.layer, makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]))),
      ),
    ),
  );
}
