import { catalogChecks, runCatalogRebuild } from './catalog-rebuild.mts';
import { traverse } from './traversal-changes.mts';
import { Layer, Duration, Effect, Fiber, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { ProjectionStatusSchema } from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import { ownerRefused } from '../search-local/outcomes.mts';
import { COLD_FILL, runColdFill } from './cold-fill.mts';
import { observeProbe } from './business.mts';
import type { RaceBuyerAnswer } from './business.mts';
import type { DrillProbe, DrillProduct } from './drill.mts';
import type { Exchange, JsonValue } from './http.mts';
import { runDrills, wordFormProbe } from './index-drills.mts';
import type { GuestRead } from './outcomes.mts';
import type { ProjectionOperator, ProjectionTuple, ProjectionWorkKind } from './projection.mts';
import { REBUILD_ACTIVATION, raceChecks, runRebuildActivation, switchesOf } from './rebuild-activation.mts';
import { LOST_INDEX, RECOVERY, runRecoveryDrill } from './recovery.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

/*
 * A scripted Commerce Search for the index drills: one storefront slice, its runs as the status read reports them, and
 * the Guest answers of the three routes before, during and after a piece of projection work. Each request starts a new
 * run; the status reports it RUNNING for `runningReads` reads, then ACTIVATED on the serving lane (or ABANDONED when
 * the scenario never settles). The Guest answers by the same phase, so a drill can be judged without any network.
 */

const SLICE_ID = '7d0b1f44-2f6a-4a51-9f53-1c0b5e1f0a01';
const LANE_ID = '7d0b1f44-2f6a-4a51-9f53-1c0b5e1f0a02';
const STARTED = '2026-12-18T10:00:00.000Z';
const PRODUCT_ID = 'c0d13f23-ec57-44f9-a10d-c43ddcaed4d9';
const OTHER_PRODUCT_ID = '72bcd003-fcd5-4676-b1c8-8354cb322ad1';
const CATEGORY_ID = '435c5d01-e47d-47da-9c2c-c1393923a45b';
const CONTENT_ID = 'clanek-o-sroubovacich';
const tuple: ProjectionTuple = {
  languageTag: 'cs',
  marketId: '5a8e0f31-03c1-4f0e-bd0b-0f3f4d7f2c10',
  storefrontAppId: 'ontos-demo-search',
};
const product: DrillProduct = { productId: PRODUCT_ID, query: 'omegazkabcdefghijca' };
const categoryProbe: DrillProbe = {
  label: 'run Category omegazkabcdefghijob',
  query: 'omegazkabcdefghijob',
  target: { id: CATEGORY_ID, kind: 'category' },
};
const articleProbe: DrillProbe = { label: 'article sroubovaky', query: 'sroubovaky' };
const synonymProbe: DrillProbe = { label: 'synonym sroubovak', query: 'sroubovak' };
const retired = { alias: 'sopkaold', word: 'omegaold' };
const NO_RESULTS = 'nulazkabcdefghij';

/** How the Guest is answered while the work runs. */
const DuringSchema = Schema.Literals(['disclosed', 'dropped', 'served', 'unavailable', 'undeclared']);
type During = typeof DuringSchema.Type;
/** What full search answers once the work settled. */
const AfterSchema = Schema.Literals(['lost', 'revived', 'same']);
type After = typeof AfterSchema.Type;

interface WorldOptions {
  readonly after?: After;
  readonly during?: During;
  /** The Category group answers `ready` and `disabled` in turn on every full search answer. */
  readonly flapping?: boolean;
  /** The run Product is not found before the drill starts. */
  readonly missingBaseline?: boolean;
  readonly missingProduct?: boolean;
  readonly outage?: 'catalog' | 'assortment' | 'missing';
  readonly refuseRequest?: boolean;
  readonly refuseStatus?: boolean;
  /** Status reads that report the new run RUNNING before it ends. */
  readonly runningReads?: number;
  readonly settles?: boolean;
}

const decodeStatus = Schema.decodeUnknownSync(ProjectionStatusSchema);
const json = (status: number, body: JsonValue): Exchange => ({ body: JSON.stringify(body), elapsedMs: 1, status });
const unavailableLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' };
const hit = (productId: string) => ({ link: unavailableLink, matches: [], name: 'Šroubovák nerezový', productId });
const emptyFull = () =>
  json(200, {
    categories: { items: [], state: 'ready' },
    content: { items: [], state: 'ready' },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    products: { items: [], total: 0 },
    state: 'results',
  });

const runId = (ordinal: number) => `7d0b1f44-2f6a-4a51-9f53-${String(ordinal).padStart(12, '0')}`;

const scriptedWorld = (options: WorldOptions = {}) => {
  const { after = 'same', during = 'served', runningReads = 1, settles = true } = options;
  const runs: { runId: string; status: 'ABANDONED' | 'ACTIVATED' | 'RUNNING' }[] = [
    { runId: runId(1), status: 'ACTIVATED' },
  ];
  const requests: ProjectionWorkKind[] = [];
  const world = { categoriesReady: true, fullAnswers: 0, readsSinceRequest: 0, worked: false, working: false };
  const statusOf = () => {
    if (world.working) {
      world.readsSinceRequest += 1;
      const newest = runs.at(-1);
      if (newest !== undefined && world.readsSinceRequest > runningReads) {
        newest.status = settles ? 'ACTIVATED' : 'ABANDONED';
        world.working = false;
        world.worked = true;
      }
    }
    const servingNow = runs.every(({ status }) => status !== 'RUNNING') && runs.at(-1)?.status === 'ACTIVATED';
    return decodeStatus({
      groupUnits: [],
      reconciliationIntervalMs: 300_000,
      slices: [
        {
          ...tuple,
          freshness: servingNow ? 'READY' : 'STALE',
          lanes: [{ laneId: LANE_ID, profileFingerprint: 'profile-1', state: 'SERVING' }],
          runs: runs.map((run) => {
            const shown = { laneId: LANE_ID, runId: run.runId, startedAt: STARTED, status: run.status };
            if (run.status !== 'RUNNING') {
              return { ...shown, finishedAt: STARTED };
            }
            return options.outage === undefined || options.outage === 'missing'
              ? shown
              : {
                  ...shown,
                  failure: {
                    code: 'UNAVAILABLE',
                    failedAttempts: 1,
                    lastAttemptAt: STARTED,
                    owner: options.outage,
                    pagesStaged: 1,
                  },
                };
          }),
          servingLaneId: LANE_ID,
          sliceId: SLICE_ID,
          state: 'ACTIVE',
        },
      ],
    });
  };
  const operator: ProjectionOperator = {
    request: (kind, step) =>
      options.refuseRequest === true
        ? Effect.fail(ownerRefused('storefront', step, 'commerce-search', 'search_projection_work_workload_required'))
        : Effect.sync(() => {
            requests.push(kind);
            runs.push({ runId: runId(runs.length + 1), status: 'RUNNING' });
            world.working = true;
            world.readsSinceRequest = 0;
            return runId(100 + requests.length);
          }),
    status:
      options.refuseStatus === true
        ? Effect.fail(ownerRefused('storefront', 'search projection status', 'commerce-search', 'forbidden'))
        : Effect.sync(statusOf),
  };
  const categories = () => {
    if (options.flapping === true) {
      world.categoriesReady = !world.categoriesReady;
    }
    return world.categoriesReady ? { items: [], state: 'ready' } : { state: 'disabled' };
  };
  const fullOf = (query: string, phase: 'after' | 'before') => {
    world.fullAnswers += 1;
    const lost = phase === 'after' && after === 'lost';
    const products: string[] = [];
    if (
      (query === product.query &&
        !(phase === 'after' && options.missingProduct === true) &&
        !(phase === 'before' && options.missingBaseline === true)) ||
      query === synonymProbe.query ||
      (!lost && query === `šroubovákem ${product.query}`)
    ) {
      products.push(PRODUCT_ID);
    }
    if (phase === 'after' && after === 'revived' && [synonymProbe.query, retired.alias, retired.word].includes(query)) {
      products.push(OTHER_PRODUCT_ID);
    }
    const group = categories();
    return json(200, {
      categories:
        query === categoryProbe.query && !lost && group.state === 'ready'
          ? { items: [{ categoryId: CATEGORY_ID, link: unavailableLink, name: 'Šroubováky' }], state: 'ready' }
          : group,
      content:
        query === articleProbe.query && !lost
          ? {
              items: [
                { contentId: CONTENT_ID, language: 'cs', link: unavailableLink, name: 'Šroubováky', useKey: 'article' },
              ],
              state: 'ready',
            }
          : { items: [], state: 'ready' },
      groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
      products: { items: products.map(hit), total: products.length },
      state: 'results',
    });
  };
  const unavailableProblem = {
    code: 'SEARCH_UNAVAILABLE',
    retryable: true,
    status: 503,
    title: 'Unavailable',
    type: 'about:blank',
  };
  const duringAnswers = {
    disclosed: () => json(503, { ...unavailableProblem, items: [hit(PRODUCT_ID)] }),
    dropped: (route) => {
      if (route === 'listing') {
        return json(200, { items: [], sort: 'RELEVANCE', state: 'results', total: 0 });
      }
      return route === 'full' ? emptyFull() : json(200, { groups: [], state: 'suggestions' });
    },
    served: (route) =>
      route === 'suggestions'
        ? json(200, { groups: [], state: 'suggestions' })
        : json(200, { items: [hit(PRODUCT_ID)], sort: 'RELEVANCE', state: 'results', total: 1 }),
    unavailable: () => json(503, unavailableProblem),
    undeclared: () => json(500, { title: 'Internal Server Error' }),
  } satisfies Record<During, (route: string) => Exchange>;
  const read: GuestRead = (route, body) =>
    Effect.sync(() => {
      const query = Option.getOrElse(Schema.decodeUnknownOption(Schema.String)(body['query']), () => '');
      if (world.working && (route !== 'full' || during !== 'served')) {
        return duringAnswers[during](route);
      }
      const phase = world.worked ? 'after' : 'before';
      if (route === 'full') {
        return fullOf(query, phase);
      }
      if (route === 'listing') {
        const items = query === product.query ? [hit(PRODUCT_ID)] : [];
        return json(200, { items, sort: 'RELEVANCE', state: 'results', total: items.length });
      }
      return json(200, { groups: [], state: 'suggestions' });
    });
  return { operator, read, requests, world };
};

const noHttp = HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`));

/** Runs a drill under the test clock to its end and answers the checks it recorded as [step, verdict] pairs. */
const runScripted = <E, R>(drill: Effect.Effect<void, E, R>) =>
  Effect.gen(function* scripted() {
    const fiber = yield* drill.pipe(
      Effect.provideService(HttpClient.HttpClient, noHttp),
      Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)),
      Effect.forkChild,
    );
    yield* TestClock.adjust(Duration.hours(2));
    yield* Fiber.join(fiber);
    const recorder = yield* ProofRecorder;
    const checks = yield* recorder.checks;
    return {
      checks,
      needs: yield* recorder.needsOnDev,
      steps: checks.map(({ step, verdict }) => [step, verdict] as const),
    };
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder));

const TIMEOUT = Duration.seconds(30);

/*
 * G1 #1697 judged against a scripted Search: the drill passes only when a REBUILD built the storefront again, it
 * serves from a run begun after the request, the Guest saw honest answers meanwhile, and the run Product, the run
 * Category and the article are found again. Anything less is FAIL, or BLOCKED when the evidence could not be taken.
 */

const coldFill = (options: WorldOptions = {}, articles = [articleProbe]) =>
  Effect.gen(function* drill() {
    const world = scriptedWorld(options);
    const result = yield* runScripted(
      runColdFill({
        articles,
        category: Option.some(categoryProbe),
        operator: world.operator,
        product,
        read: world.read,
        timeout: TIMEOUT,
        tuple,
      }),
    );
    return { ...result, requests: world.requests };
  });

const coldFillVerdict = (steps: readonly (readonly [string, string])[], suffix: string) =>
  steps.find(([step]) => step === `${COLD_FILL}: ${suffix}`)?.[1];

it.effect('passes a REBUILD that serves again and finds the Product, Category and article as before', () =>
  Effect.gen(function* wellBehaved() {
    const { requests, steps } = yield* coldFill();
    expect(requests).toEqual(['REBUILD']);
    expect(steps.every(([, verdict]) => verdict === 'PASS')).toBe(true);
    expect(steps.map(([step]) => step)).toEqual([
      `${COLD_FILL}: Search queues REBUILD`,
      `${COLD_FILL}: every slice of the storefront is built again from an empty generation and serves`,
      `${COLD_FILL}: every 5xx is a declared retryable 503/504 problem and every question is answered`,
      `${COLD_FILL}: no complete answer leaves out the published Product`,
      `${COLD_FILL}: no problem carries results`,
      `${COLD_FILL}: "run Product ${product.query}" answers as before`,
      `${COLD_FILL}: "${categoryProbe.label}" answers as before`,
      `${COLD_FILL}: "${articleProbe.label}" answers as before`,
    ]);
  }),
);

it.effect('fails a complete answer without the published Product while the slice is rebuilt', () =>
  Effect.gen(function* dropped() {
    const { steps } = yield* coldFill({ during: 'dropped' });
    expect(coldFillVerdict(steps, 'no complete answer leaves out the published Product')).toBe('FAIL');
  }),
);

it.effect('fails a rebuild that never serves again and a Category or article lost by the rebuild', () =>
  Effect.gen(function* notServing() {
    const abandoned = yield* coldFill({ settles: false });
    expect(
      coldFillVerdict(
        abandoned.steps,
        'every slice of the storefront is built again from an empty generation and serves',
      ),
    ).toBe('FAIL');
    const lost = yield* coldFill({ after: 'lost' });
    expect(coldFillVerdict(lost.steps, `"${categoryProbe.label}" answers as before`)).toBe('FAIL');
    expect(coldFillVerdict(lost.steps, `"${articleProbe.label}" answers as before`)).toBe('FAIL');
    expect(coldFillVerdict(lost.steps, `"run Product ${product.query}" answers as before`)).toBe('PASS');
  }),
);

it.effect('fails a refused request and blocks a drill without status or without an article to look for', () =>
  Effect.gen(function* refusals() {
    const refused = yield* coldFill({ refuseRequest: true });
    expect(refused.steps).toEqual([[`${COLD_FILL}: Search queues REBUILD`, 'FAIL']]);
    expect(refused.checks[0]?.fields).toMatchObject({ reason: 'search_projection_work_workload_required' });
    const unread = yield* coldFill({ refuseStatus: true });
    expect(unread.steps).toEqual([[`${COLD_FILL}: projection status before the drill`, 'BLOCKED']]);
    expect(unread.requests).toEqual([]);
    const noArticle = yield* coldFill({}, []);
    expect(coldFillVerdict(noArticle.steps, 'a Demo article is found again')).toBe('BLOCKED');
  }),
);

/*
 * G5 #1701 judged against a scripted Search: the configuration change runs once the REBUILD's run is seen open, the
 * rebuilt storefront serves afterwards, and the Category group of the answers follows the activation and its rollback
 * in order. A rebuild that ended before the activation began leaves the overlap BLOCKED; a group that flips back and
 * forth mixes old and new and FAILs.
 */

const rebuildActivation = (options: WorldOptions = {}) =>
  Effect.gen(function* activationDrill() {
    const world = scriptedWorld(options);
    let activations = 0;
    const result = yield* runScripted(
      runRebuildActivation({
        activate: Effect.sync(() => {
          activations += 1;
        }),
        operator: world.operator,
        product,
        read: world.read,
        timeout: TIMEOUT,
        tuple,
      }),
    );
    return { ...result, activations, requests: world.requests };
  });

const activationVerdict = (steps: readonly (readonly [string, string])[], suffix: string) =>
  steps.find(([step]) => step === `${REBUILD_ACTIVATION}: ${suffix}`)?.[1];

it.effect('passes an activation that began while the storefront was rebuilding and answers wholly old or new', () =>
  Effect.gen(function* overlapped() {
    const { activations, requests, steps } = yield* rebuildActivation({ runningReads: 2 });
    expect(requests).toEqual(['REBUILD']);
    expect(activations).toBe(1);
    expect(steps.every(([, verdict]) => verdict === 'PASS')).toBe(true);
    expect(activationVerdict(steps, 'the activation began while the storefront was rebuilding')).toBe('PASS');
  }),
);

it.effect('blocks the overlap when the rebuild ended first and still runs and restores the configuration', () =>
  Effect.gen(function* ended() {
    const { activations, steps } = yield* rebuildActivation({ runningReads: 0 });
    expect(activations).toBe(1);
    expect(activationVerdict(steps, 'the activation began while the storefront was rebuilding')).toBe('BLOCKED');
    expect(activationVerdict(steps, 'every slice of the storefront serves again from the rebuilt generation')).toBe(
      'PASS',
    );
  }),
);

it.effect('fails answers whose Category group flips back and forth, and a rebuild that never serves', () =>
  Effect.gen(function* mixed() {
    const flapping = yield* rebuildActivation({ flapping: true, runningReads: 4 });
    expect(activationVerdict(flapping.steps, 'every answer is wholly old or wholly new')).toBe('FAIL');
    const abandoned = yield* rebuildActivation({ settles: false });
    expect(
      activationVerdict(abandoned.steps, 'every slice of the storefront serves again from the rebuilt generation'),
    ).toBe('FAIL');
    expect(switchesOf(['ready', 'disabled', 'disabled', 'ready'])).toBe(2);
  }),
);

it.effect('neither queues work nor changes the configuration without the status or with a refused request', () =>
  Effect.gen(function* refused() {
    const unread = yield* rebuildActivation({ refuseStatus: true });
    expect(unread.steps).toEqual([[`${REBUILD_ACTIVATION}: projection status before the drill`, 'BLOCKED']]);
    expect(unread.activations).toBe(0);
    const denied = yield* rebuildActivation({ refuseRequest: true });
    expect(denied.steps).toEqual([[`${REBUILD_ACTIVATION}: Search queues REBUILD`, 'FAIL']]);
    expect(denied.activations).toBe(0);
  }),
);

/*
 * G6 #1702 and H4 #1707 judged against a scripted Search: losing the index (RECOVER) passes only when every slice of
 * the seller serves again, every Guest answer meanwhile was honest, and every probe, synonyms included, answers as
 * before. A Product a synonym brings back that the complete answer before did not have is a revival and FAILs. The
 * owner outage cannot be brought about on DEV and is always BLOCKED and listed as a need.
 */

const recover = (options: WorldOptions = {}, synonyms = [synonymProbe]) =>
  Effect.gen(function* drill() {
    const world = scriptedWorld(options);
    const result = yield* runScripted(
      runRecoveryDrill({
        articles: [articleProbe],
        category: Option.some(categoryProbe),
        noResults: NO_RESULTS,
        operator: world.operator,
        product,
        read: world.read,
        retired,
        synonyms,
        timeout: TIMEOUT,
        wordForm: wordFormProbe(product),
      }),
    );
    return { ...result, requests: world.requests };
  });

const recoveryVerdict = (steps: readonly (readonly [string, string])[], step: string) =>
  steps.find(([name]) => name === step)?.[1];

it.effect('passes a recovery that serves again and answers every probe and synonym as before the loss', () =>
  Effect.gen(function* wellBehaved() {
    const { needs, requests, steps } = yield* recover({ during: 'unavailable' });
    expect(requests).toEqual(['RECOVER']);
    expect(steps.every(([, verdict]) => verdict === 'PASS')).toBe(true);
    expect(
      recoveryVerdict(
        steps,
        `${LOST_INDEX}: every slice of the Demo seller serves again from a generation built after the loss`,
      ),
    ).toBe('PASS');
    expect(recoveryVerdict(steps, `${RECOVERY}: "${synonymProbe.label}" answers as before`)).toBe('PASS');
    expect(recoveryVerdict(steps, `${RECOVERY}: the no-results word still finds nothing`)).toBe('PASS');
    expect(steps.some(([step]) => step.includes('owner outage'))).toBe(false);
    expect(needs).toEqual([]);
  }),
);

it.effect('fails a Product a synonym revives and Categories or articles lost by the recovery', () =>
  Effect.gen(function* revived() {
    const revival = yield* recover({ after: 'revived' });
    expect(recoveryVerdict(revival.steps, `${RECOVERY}: "${synonymProbe.label}" answers as before`)).toBe('FAIL');
    for (const label of ['retired synonym', 'retired text Product']) {
      expect(recoveryVerdict(revival.steps, `${RECOVERY}: ${label} stays absent`)).toBe('FAIL');
    }
    const lost = yield* recover({ after: 'lost' });
    expect(recoveryVerdict(lost.steps, `${RECOVERY}: "run Product word form" answers as before`)).toBe('FAIL');
    expect(recoveryVerdict(lost.steps, `${RECOVERY}: "${categoryProbe.label}" answers as before`)).toBe('FAIL');
    expect(recoveryVerdict(lost.steps, `${RECOVERY}: "${articleProbe.label}" answers as before`)).toBe('FAIL');
  }),
);

it.effect('fails an undeclared 5xx or a problem carrying results while the index is lost', () =>
  Effect.gen(function* dishonest() {
    const undeclared = yield* recover({ during: 'undeclared' });
    expect(
      recoveryVerdict(
        undeclared.steps,
        `${LOST_INDEX}: every 5xx is a declared retryable 503/504 problem and every question is answered`,
      ),
    ).toBe('FAIL');
    const disclosed = yield* recover({ during: 'disclosed' });
    expect(recoveryVerdict(disclosed.steps, `${LOST_INDEX}: no problem carries results`)).toBe('FAIL');
  }),
);

it.effect(
  'blocks the synonym check without an active run synonym and blocks retirement checks when RECOVER is refused',
  () =>
    Effect.gen(function* noSynonyms() {
      const { steps } = yield* recover({}, []);
      expect(recoveryVerdict(steps, `${RECOVERY}: Lexicon synonyms answer as before`)).toBe('BLOCKED');
      const refused = yield* recover({ refuseRequest: true });
      expect(refused.steps).toEqual([
        [`${LOST_INDEX}: Search queues RECOVER`, 'FAIL'],
        [`${RECOVERY}: retired synonym stays absent`, 'BLOCKED'],
        [`${RECOVERY}: retired text Product stays absent`, 'BLOCKED'],
      ]);
    }),
);

/*
 * The index drills in their order on one scripted storefront: G1 REBUILD, G5 REBUILD with the configuration change,
 * then G6/H4 RECOVER. Each starts only after the one before ended with the storefront serving again.
 */

it.effect('runs fill from empty, activation during a rebuild and recovery in order, each ending served', () =>
  Effect.gen(function* drills() {
    const world = scriptedWorld({ runningReads: 2 });
    let activations = 0;
    const { steps } = yield* runScripted(
      runDrills(
        {
          articles: [articleProbe],
          category: Option.some(categoryProbe),
          noResults: NO_RESULTS,
          operator: world.operator,
          product,
          read: world.read,
          retired,
          timeout: TIMEOUT,
          tuple,
        },
        Effect.sync(() => {
          activations += 1;
        }),
        (runRecovery) => runRecovery([synonymProbe]),
      ),
    );
    expect(world.requests).toEqual(['REBUILD', 'REBUILD', 'RECOVER']);
    expect(activations).toBe(1);
    const settles = steps.filter(([step]) => step.includes('serves'));
    expect(settles.map(([, verdict]) => verdict)).toEqual(['PASS', 'PASS', 'PASS']);
    expect(steps.filter(([step]) => step.startsWith(COLD_FILL)).every(([, verdict]) => verdict === 'PASS')).toBe(true);
    expect(
      steps.filter(([step]) => step.startsWith(REBUILD_ACTIVATION)).every(([, verdict]) => verdict === 'PASS'),
    ).toBe(true);
    expect(steps.filter(([step]) => step.startsWith(LOST_INDEX)).every(([, verdict]) => verdict === 'PASS')).toBe(true);
    expect(recoveryVerdict(steps, `${RECOVERY}: "${synonymProbe.label}" answers as before`)).toBe('PASS');
  }),
);

const scriptedBuyer = (answers: readonly RaceBuyerAnswer[], resealed = true) => {
  let next = 0;
  return {
    absent: Effect.succeed(true),
    deny: Effect.succeed(true),
    resealed: Effect.succeed(resealed),
    sample: Effect.sync(() => {
      const current = answers[Math.min(next, answers.length - 1)] ?? 'same';
      next += 1;
      return current;
    }),
  };
};
it.effect('G5 rejects a missing probe even with a healthy buyer and a revival confined to English Full Search', () =>
  Effect.gen(function* probeTest() {
    const missing = raceChecks({ absent: null, buyer: scriptedBuyer(['same']), deny: null, english: null });
    const result = yield* runScripted(Effect.andThen(missing.sample, missing.finish(true)));
    expect(result.steps[0]?.[1]).toBe('BLOCKED');
    const { read } = scriptedWorld();
    const probe = { productId: PRODUCT_ID, query: product.query };
    const absent = (revive: boolean) =>
      observeProbe(
        probe,
        (route, locale) =>
          read(route, { locale, query: revive && route === 'full' && locale === 'en' ? probe.query : 'empty' }),
        false,
      ).pipe(Effect.provideService(HttpClient.HttpClient, noHttp));
    expect(yield* absent(false)).toBe(true);
    expect(yield* absent(true)).toBe(false);
  }),
);
it.effect('G5 needs the exact probe on every route before DENY, including English suggestions', () =>
  Effect.gen(function* positiveControl() {
    const { read } = scriptedWorld();
    const visible = (missing: boolean) =>
      observeProbe(
        { productId: PRODUCT_ID, query: product.query },
        (route, locale) => {
          if (route !== 'suggestions') {
            return read(route, { locale, query: product.query });
          }
          const groups = missing && locale === 'en' ? [] : [{ group: 'PRODUCTS', items: [hit(PRODUCT_ID)] }];
          return Effect.succeed(json(200, { groups, state: 'suggestions' }));
        },
        true,
      ).pipe(Effect.provideService(HttpClient.HttpClient, noHttp));
    expect(yield* visible(false)).toBe(true);
    expect(yield* visible(true)).toBe(false);
  }),
);
const raceRun = (buyer: ReturnType<typeof scriptedBuyer>, visibleAfterActivation = false, revived = false) =>
  Effect.gen(function* scriptedRaceRun() {
    let visible = false;
    const race = raceChecks({
      absent: Effect.sync(() => !visible),
      buyer,
      deny: Effect.succeed(true),
      english: Effect.succeed(true),
    });
    const { steps } = yield* runScripted(
      Effect.gen(function* scriptedRace() {
        yield* race.sample;
        yield* race.withdraw;
        yield* race.sample;
        visible = visibleAfterActivation;
        yield* race.afterActivation;
        visible = revived;
        yield* race.afterRollback;
        yield* race.sample;
        yield* race.finish(true);
      }),
    );
    return steps.map(([, verdict]) => verdict);
  });
it.effect('G5 blocks missing controls and fails only the named check of each wrong behaviour', () =>
  Effect.gen(function* raceTest() {
    const missing = raceChecks({ absent: null, buyer: null, deny: null, english: null });
    const blocked = yield* runScripted(missing.finish(true));
    expect(blocked.steps.map(([, v]) => v)).toEqual(Array.from({ length: 7 }, () => 'BLOCKED'));
    const pass = 'PASS';
    const buyer = scriptedBuyer(['same']);
    expect((yield* raceRun({ ...buyer, absent: Effect.succeed(false) }))[0]).toBe('FAIL');
    expect((yield* raceRun({ ...buyer, deny: Effect.succeed(false) }))[0]).toBe('BLOCKED');
    // A correct product: buyer A's lane is unsealed by the run's Assortment writes, then resealed.
    expect(yield* raceRun(scriptedBuyer(['same', 'unavailable', 'live']))).toEqual(
      Array.from({ length: 7 }, () => pass),
    );
    // Buyer A is shown the withdrawn Product, or answers anything else, or never returns to its baseline.
    expect(yield* raceRun(scriptedBuyer(['same', 'shown', 'unavailable']))).toEqual([
      'FAIL',
      pass,
      pass,
      pass,
      pass,
      pass,
      pass,
    ]);
    expect(yield* raceRun(scriptedBuyer(['unavailable', 'drift', 'same']))).toEqual([
      pass,
      'FAIL',
      pass,
      pass,
      pass,
      pass,
      pass,
    ]);
    expect(yield* raceRun(scriptedBuyer(['same', 'unavailable'], false))).toEqual([
      pass,
      pass,
      'FAIL',
      pass,
      pass,
      pass,
      pass,
    ]);
    // The withdrawn probe returns after the activation (also failing the throughout check), or after the rollback.
    expect(yield* raceRun(scriptedBuyer(['same']), true)).toEqual([pass, pass, pass, pass, 'FAIL', 'FAIL', pass]);
    expect(yield* raceRun(scriptedBuyer(['same']), false, true)).toEqual([
      pass,
      pass,
      pass,
      pass,
      'FAIL',
      pass,
      'FAIL',
    ]);
    // Without an observed overlap nothing is asked after the window: the reseal check stays BLOCKED.
    const unobserved = raceChecks({ absent: null, buyer: scriptedBuyer(['same'], false), deny: null, english: null });
    const late = yield* runScripted(Effect.andThen(unobserved.sample, unobserved.finish(false)));
    expect(late.steps.map(([, v]) => v).slice(0, 3)).toEqual(['BLOCKED', 'BLOCKED', 'BLOCKED']);
  }),
);

const Broken = Schema.Literals(['deny', 'insert', 'rename']);
const traversal = (runningReads: number, broken: readonly (typeof Broken.Type)[] = []) => {
  const { operator } = scriptedWorld({ runningReads });
  const third = { productId: OTHER_PRODUCT_ID, query: 'third' };
  const fresh = 'fresh';
  const added = { productId: CATEGORY_ID, query: 'added' };
  let denied = false;
  let current = product.query;
  const read: GuestRead = (_, body) =>
    Effect.sync(() => {
      const { query } = body;
      const hits: string[] = [];
      if (query === third.query && (!denied || broken.includes('deny'))) {
        hits.push(third.productId);
      }
      if (query === added.query && !broken.includes('insert')) {
        hits.push(added.productId);
      }
      if (query === current) {
        hits.push(product.productId);
      }
      return json(200, {
        categories: { items: [], state: 'ready' },
        content: { items: [], state: 'ready' },
        groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
        products: { items: hits.map(hit), total: hits.length },
        state: 'results',
      });
    });
  return runScripted(
    traverse({
      deny: Effect.sync(() => {
        denied = true;
        return true;
      }),
      fresh,
      insert: Effect.succeed(Option.some(added)),
      operator,
      product,
      read,
      rename: (word) =>
        Effect.sync(() => {
          if (!broken.includes('rename')) {
            current = word;
          }
          return true;
        }),
      third,
      timeout: Duration.seconds(5),
      tuple,
    }),
  );
};
it.effect(
  'G4 requires each committed change inside the observed run, catches lost writes and disclosed DENY, restores',
  () =>
    Effect.gen(function* test() {
      const verdicts = ({ steps }: Awaited<Effect.Success<ReturnType<typeof traversal>>>) => steps.map(([, v]) => v);
      expect(verdicts(yield* traversal(5))).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
      // Each lost change fails its own checks and no other: publication, rename (new and old word), denial.
      expect(verdicts(yield* traversal(5, ['insert']))).toEqual(['FAIL', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
      expect(verdicts(yield* traversal(5, ['rename']))).toEqual(['PASS', 'FAIL', 'FAIL', 'PASS', 'PASS', 'PASS']);
      expect(verdicts(yield* traversal(5, ['deny']))).toEqual(['PASS', 'PASS', 'PASS', 'FAIL', 'FAIL', 'PASS']);
      expect(verdicts(yield* traversal(0))).toEqual(['BLOCKED', 'BLOCKED', 'BLOCKED', 'BLOCKED', 'BLOCKED', 'BLOCKED']);
      expect(verdicts(yield* traversal(3))).toEqual(['PASS', 'BLOCKED', 'BLOCKED', 'BLOCKED', 'BLOCKED', 'PASS']);
    }),
);

const catalogScenario = (options: WorldOptions = {}, missing = '') =>
  Effect.gen(function* scenario() {
    const { operator, read, requests } = scriptedWorld({ outage: 'catalog', ...options });
    const signal = (name: string) => Effect.succeed(name !== missing);
    const { checks, steps } = yield* runScripted(
      runCatalogRebuild({
        operator,
        product,
        read,
        timeout: TIMEOUT,
        tuple,
        window: missing === 'file' ? undefined : { confirmed: signal, wait: signal },
      }),
    );
    return { checks, requests, steps };
  });
it.effect('observes a single Catalog rebuild through recovery without inferring an owner reason from RUNNING', () =>
  Effect.gen(function* test() {
    const { requests, steps } = yield* catalogScenario();
    expect(requests).toEqual(['REBUILD']);
    for (const step of [catalogChecks.serving, catalogChecks.pending, catalogChecks.complete, catalogChecks.products]) {
      expect(steps).toContainEqual([step, 'PASS']);
    }
    expect(steps).toContainEqual([catalogChecks.reason, 'PASS']);
  }),
);
for (const [step, options] of [
  [catalogChecks.reason, { outage: 'missing', runningReads: 100 }],
  [catalogChecks.reason, { outage: 'assortment' }],
  [catalogChecks.serving, { during: 'dropped' }],
  [catalogChecks.pending, { runningReads: 0 }],
  [catalogChecks.complete, { settles: false }],
  [catalogChecks.products, { missingProduct: true }],
] as const) {
  it.effect(`fails the named check: ${step} ${'outage' in options ? options.outage : ''}`, () =>
    Effect.gen(function* test() {
      const { steps } = yield* catalogScenario(options);
      expect(steps).toContainEqual([step, 'FAIL']);
    }),
  );
}
const restoredSignal = 'Catalog restored';
for (const [missing, expected] of [
  ['file', '--drill-window'],
  ['Catalog ready', 'one app service'],
  ['Catalog down', 'Catalog down'],
  [restoredSignal, restoredSignal],
] as const) {
  it.effect(`blocks without the Catalog window prerequisite: ${missing}`, () =>
    Effect.gen(function* test() {
      const { checks, requests } = yield* catalogScenario({}, missing);
      const completion = checks.find(({ step }) => step === catalogChecks.complete);
      expect(completion?.verdict).toBe('BLOCKED');
      expect(completion?.expected).toContain(expected);
      if (missing !== restoredSignal) {
        expect(requests).toEqual([]);
      }
    }),
  );
}
it.effect('fails a refused Catalog rebuild request', () =>
  Effect.gen(function* test() {
    const { steps } = yield* catalogScenario({ refuseRequest: true });
    expect(steps).toContainEqual(['G1 Catalog: Search queues REBUILD during the outage', 'FAIL']);
    // The earlier step already fails; the checks it prevents are blocked, never failed a second time.
    for (const step of Object.values(catalogChecks)) {
      expect(steps).toContainEqual([step, 'BLOCKED']);
    }
  }),
);
for (const [name, options] of [
  ['an unreadable projection status', { refuseStatus: true }],
  ['a missing Product baseline', { missingBaseline: true }],
] as const) {
  it.effect(`blocks every Catalog check behind ${name}`, () =>
    Effect.gen(function* test() {
      const { requests, steps } = yield* catalogScenario(options);
      expect(steps.filter(([, verdict]) => verdict === 'FAIL')).toHaveLength(1);
      for (const step of Object.values(catalogChecks)) {
        expect(steps).toContainEqual([step, 'BLOCKED']);
      }
      expect(requests).toEqual([]);
    }),
  );
}
it.effect('does not count safe unavailability as a served or empty previous index', () =>
  Effect.gen(function* test() {
    const { steps } = yield* catalogScenario({ during: 'unavailable' });
    expect(steps).toContainEqual([catalogChecks.serving, 'BLOCKED']);
  }),
);
