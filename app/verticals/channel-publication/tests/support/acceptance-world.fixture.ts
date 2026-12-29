import type { ActionCollectorMethods } from '@app/core-runtime';
import { createActionCollector } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Deferred, Effect, Exit, Fiber, Layer, Predicate, Ref, Schema, Stream } from 'effect';
import { Digest } from 'effect/crypto';
import { HttpClientRequest } from 'effect/http';
import type { HttpClient } from 'effect/http';

import { CreateTargetPayloadSchema } from '../../shared/operator-contracts.ts';
import { deactivateFeedAction } from '../../src/actions/deactivate-feed.action.ts';
import {
  ActivationEpochSchema,
  ConfigurationVersionSchema,
  PublicationTargetIdSchema,
} from '../../src/domain/identifiers.ts';
import { refreshRequestedDomainEvents } from '../../src/operations/refresh-request.ts';
import { OutputBuildersLive } from '../../src/ports/output-builders-live.ts';
import { OutputBuilders } from '../../src/ports/output-builder.ts';
import type { BuildOutcome } from '../../src/ports/output-builder.ts';
import type { OwnerEvidence } from '../../src/ports/outcomes.ts';
import { FeedStatePortDatabaseLive } from '../../src/refresh/feed-state.ts';
import { invalidationIntakeOver } from '../../src/refresh/invalidation.ts';
import type { InvalidationInput } from '../../src/refresh/invalidation.ts';
import { targetOperationsService } from '../../src/services/target-operations.service.ts';
import { composedBuilderInputs } from './composed-world.fixture.ts';
import type { WorldOffer, WorldOptions } from './feed-world.fixture.ts';
import { lifecycleWorldOver } from './lifecycle-world.fixture.ts';
import type { LifecycleWorld } from './lifecycle-world.fixture.ts';
import { operatorOwners, testPublicKeyOf } from './operator-owners.fixture.ts';
import { servedPublicDocuments, servingLayer } from './public-documents-harness.fixture.ts';
import { admit, databaseOf, runWorker } from './refresh-world.fixture.ts';
import type { WorkerRunOptions } from './refresh-world.fixture.ts';
import { schemaWorld, uuid } from './schema-world.fixture.ts';
import type { SeededTarget } from './schema-world.fixture.ts';
import { keyOf, sitemapLocationPort } from './sitemap-world.fixture.ts';
import type { SitemapWorld, WorldAddress } from './sitemap-world.fixture.ts';
import { childrenNamed, parseXml, textOf } from './xml-wellformed.ts';
import type { RestoreHoldLayer } from './restore-hold.fixture.ts';

/*
 * The acceptance world of #1745 to #1747: PostgreSQL with the runtime role, the operator operations the Actions call, the
 * worker's own `runBuild` with the production `OutputBuilders` over the stored feed state, and the served bytes read
 * from a real Node socket.
 *
 * Substituted, so nothing here is an integrated PASS: every owner port (a test world states the facts), the derivation of
 * public keys, Core's gate of the system Actions, and the serving boundary, which is the test-owned `HttpApi` over the
 * real `PublicDocuments` service. D27 has no production public route.
 */

export const OPERATOR = '00000000-0000-4000-8000-0000000000d6';
const MODULE_KEY = 'commerce.channel-publication';

export const acceptanceServices = Layer.mergeAll(NodeCrypto.layer, operatorOwners);

export const makeAcceptanceWorld = schemaWorld.pipe(Effect.flatMap(lifecycleWorldOver));

/** What the owners state at one moment. A change of the owners' facts is a later build with other ones. */
export interface OwnerFacts {
  /** How the Catalog answers for the inventory of a feed; a whole and established one when not given. */
  readonly inventory?: WorldOptions;
  readonly offers?: readonly WorldOffer[];
  /** Where the owner of addresses serves the sitemap parts of the built site. */
  readonly partBase?: string;
  readonly sitemap?: SitemapWorld;
}

/** Every input of both builders, answered by the test owners of those facts. */
export const ownerInputs = ({ inventory, offers = [], partBase = 'https://obchod.cz/', sitemap = {} }: OwnerFacts) =>
  Layer.merge(composedBuilderInputs(sitemap, offers, new Map(), inventory), sitemapLocationPort(partBase));

type BuilderInputs = ReturnType<typeof ownerInputs>;

/** One public address of the test site in one language. */
export const page = (route: WorldAddress['route'], path: string, language = 'cs'): WorldAddress => ({
  language,
  route,
  url: `https://obchod.cz${path}`,
});

/** The owners' facts of a site that discloses exactly these pages, in these languages. */
export const siteOf = (pages: readonly WorldAddress[], languages: readonly string[] = ['cs']): OwnerFacts => ({
  sitemap: {
    disclosed: new Set(pages.map((disclosed) => keyOf(disclosed.route, disclosed.language))),
    inventory: pages,
    pageSize: 5000,
    scopes: [{ host: 'obchod.cz', languages, pathPrefix: '/' }],
  },
});

/** The production builders over test owners and the feed state this database really holds. */
export const buildersOver = (world: LifecycleWorld, inputs: BuilderInputs) =>
  OutputBuildersLive.pipe(
    // The stored feed state comes last, so it replaces the in-memory one of the test owners.
    Layer.provide(Layer.mergeAll(inputs, FeedStatePortDatabaseLive.pipe(Layer.provide(databaseOf(world))))),
  );

// By default only INPUT has a deadline. The expiry test must detect staging that ignores those rows.
export const boundedUntil = (
  builders: Layer.Layer<OutputBuilders>,
  validUntil: DateTime.Utc,
  options: { readonly completenessUntil?: DateTime.Utc; readonly unbounded?: OwnerEvidence['owner'] } = {},
) => {
  const bounded = (outcome: BuildOutcome): BuildOutcome =>
    Predicate.isTagged(outcome, 'Built')
      ? {
          ...outcome,
          completeness:
            options.completenessUntil !== undefined && Predicate.isTagged(outcome.completeness, 'SetComplete')
              ? {
                  ...outcome.completeness,
                  evidence: { ...outcome.completeness.evidence, validUntil: options.completenessUntil },
                }
              : outcome.completeness,
          evidence: outcome.evidence.map((stated) =>
            stated.owner === options.unbounded ? stated : { ...stated, validUntil },
          ),
        }
      : outcome;
  return Layer.effect(
    OutputBuilders,
    OutputBuilders.pipe(
      Effect.map(({ build }) => ({
        build: (request: Parameters<typeof build>[0]) => build(request).pipe(Effect.map(bounded)),
      })),
    ),
  ).pipe(Layer.provide(builders));
};

const Target = Schema.Struct({
  activationEpoch: Schema.Int,
  currentConfigurationVersion: Schema.Int,
});

export const stateOf = Effect.fn('Acceptance.stateOf')(function* stateOf(world: LifecycleWorld, target: SeededTarget) {
  const [state] = yield* world.select(
    Target,
    `SELECT activation_epoch::int AS "activationEpoch",
       current_configuration_version::int AS "currentConfigurationVersion"
     FROM "channel_publication".publication_target WHERE id = $1`,
    [target.targetId],
  );
  return state ?? (yield* Effect.die(`no target ${target.targetId}`));
});

const Failure = Schema.Struct({ reason: Schema.String });

/** The reason the newest build attempt of the target ended without a candidate. */
export const lastFailureReason = (world: LifecycleWorld, target: SeededTarget) =>
  world
    .select(
      Failure,
      `SELECT coalesce(failure_reason, '') AS reason FROM "channel_publication".generation_attempt
       WHERE target_id = $1 ORDER BY generation_sequence DESC LIMIT 1`,
      [target.targetId],
    )
    .pipe(Effect.map((rows) => rows[0]?.reason));

/**
 * The worker's run as `runWorker` does it, at the target's current activation and with the owners that confirm the
 * contexts the operator operations of this world verify.
 */
export const workerRun = Effect.fnUntraced(function* workerRun<Failure>(
  world: LifecycleWorld,
  target: SeededTarget,
  builders: Layer.Layer<OutputBuilders, Failure>,
  options: WorkerRunOptions = {},
) {
  const { activationEpoch } = yield* stateOf(world, target);
  return yield* runWorker(world, target, builders, { activationEpoch, owners: operatorOwners, ...options });
});

type Operations = Effect.Success<ReturnType<typeof targetOperationsService>>;

const policy = deactivateFeedAction.descriptor.accessEvidencePolicy;

/** The collectors of one Action: the one of a refresh request and the one of a withdrawal, which announce other events. */
const refreshCollector = (): ActionCollectorMethods<typeof refreshRequestedDomainEvents> =>
  createActionCollector(refreshRequestedDomainEvents, MODULE_KEY, policy);
const withdrawalCollector = (): ActionCollectorMethods<typeof deactivateFeedAction.descriptor.domainEvents> =>
  createActionCollector(deactivateFeedAction.descriptor.domainEvents, MODULE_KEY, policy);

/** One operator Action transaction over the service the registered Action uses. */
export const act = <Value, Failure, Requirements>(
  world: LifecycleWorld,
  tenantId: string,
  operate: (
    operations: Operations,
    collector: ReturnType<typeof refreshCollector>,
    withdrawals: ReturnType<typeof withdrawalCollector>,
  ) => Effect.Effect<Value, Failure, Requirements>,
) =>
  world.inTenant(tenantId, (transaction) =>
    targetOperationsService(transaction).pipe(
      Effect.flatMap((operations) => operate(operations, refreshCollector(), withdrawalCollector())),
    ),
  );

interface Application {
  readonly storefrontAppId: string;
  readonly storefrontApplicationId: string;
}

export const newApplication = Effect.gen(function* application() {
  return { storefrontAppId: 'shop-cz', storefrontApplicationId: yield* uuid } satisfies Application;
});

export interface FeedSpec {
  readonly account: string;
  readonly application: Application;
  readonly channel?: 'B2B' | 'B2C';
  readonly language?: string;
  readonly output: 'GOOGLE_MERCHANT' | 'HEUREKA' | 'ZBOZI';
  readonly sellingLegalEntityId: string;
  readonly source?: string;
  readonly tenantId: string;
}

const registrationPayload = ({ account, output, source = 'eshop-feed' }: FeedSpec) => {
  const registration = { accountKey: account, sourceKey: source, targetCountry: 'CZ' };
  return output === 'GOOGLE_MERCHANT' ? { ...registration, feedLabel: 'CZ' } : registration;
};

/** The create payload of a feed with its registration, decoded as the Action decodes it. */
export const feedPayloadOf = (spec: FeedSpec) =>
  Schema.decodeUnknownEffect(CreateTargetPayloadSchema)({
    context: {
      _tag: 'FeedContext',
      application: spec.application,
      audience: 'PUBLIC',
      channel: spec.channel ?? 'B2C',
      commercial: { currency: 'CZK', marketId: 'cz-market', sellingLegalEntityId: spec.sellingLegalEntityId },
      language: spec.language ?? 'cs',
      output: spec.output,
    },
    displayName: `${spec.output} ${spec.channel ?? 'B2C'}`,
    registration: registrationPayload(spec),
  });

const seeded = (tenantId: string, targetId: string, output: SeededTarget['output']): SeededTarget => ({
  output,
  publicKey: testPublicKeyOf(tenantId, targetId),
  targetId,
  tenantId,
});

const createFeed = Effect.fn('Acceptance.createFeed')(function* createFeed(world: LifecycleWorld, spec: FeedSpec) {
  const payload = yield* feedPayloadOf(spec);
  const created = yield* act(world, spec.tenantId, (operations, collector) =>
    operations.createTarget({ collector, payload, principalId: OPERATOR }),
  );
  return seeded(spec.tenantId, created.targetId, spec.output);
});

export const activate = Effect.fn('Acceptance.activate')(function* activate(
  world: LifecycleWorld,
  target: SeededTarget,
) {
  const { activationEpoch } = yield* stateOf(world, target);
  const output = target.output === 'SITEMAP' ? yield* Effect.die('a sitemap is not activated here') : target.output;
  return yield* act(world, target.tenantId, (operations, collector) =>
    operations.activateFeed(
      collector,
      {
        expectedActivationEpoch: ActivationEpochSchema.make(activationEpoch),
        output,
        targetId: PublicationTargetIdSchema.make(target.targetId),
      },
      OPERATOR,
    ),
  );
});

/** A feed that is created, holds its registration and is activated. */
export const activeFeed = Effect.fn('Acceptance.activeFeed')(function* activeFeed(
  world: LifecycleWorld,
  spec: FeedSpec,
) {
  const target = yield* createFeed(world, spec);
  yield* activate(world, target);
  return target;
});

/** One application of its own selling company, with one active Heureka feed. */
export const shop = Effect.fnUntraced(function* shop(
  world: LifecycleWorld,
  tenantId: string,
  patch: Partial<FeedSpec> = {},
) {
  const spec = {
    account: yield* uuid,
    application: yield* newApplication,
    output: 'HEUREKA',
    sellingLegalEntityId: yield* uuid,
    tenantId,
    ...patch,
  } satisfies FeedSpec;
  return { spec, target: yield* activeFeed(world, spec) };
});

export const expireRunningLease = (world: LifecycleWorld, target: SeededTarget) =>
  world.run(
    `UPDATE "channel_publication".generation_attempt SET lease_expires_at = now() - interval '1 second'
     WHERE tenant_id = $1 AND target_id = $2 AND state = 'RUNNING'`,
    [target.tenantId, target.targetId],
  );

export const createSitemap = Effect.fn('Acceptance.createSitemap')(function* createSitemap(
  world: LifecycleWorld,
  spec: { readonly application: Application; readonly host: string; readonly tenantId: string },
) {
  const payload = yield* Schema.decodeUnknownEffect(CreateTargetPayloadSchema)({
    context: {
      _tag: 'SitemapContext',
      application: spec.application,
      audience: 'PUBLIC',
      channel: 'B2C',
      siteArea: { host: spec.host, pathPrefix: '/' },
    },
  });
  const created = yield* act(world, spec.tenantId, (operations, collector) =>
    operations.createTarget({ collector, payload, principalId: OPERATOR }),
  );
  return seeded(spec.tenantId, created.targetId, 'SITEMAP');
});

/**
 * The scheduled rebuild, the only one a sitemap has: the test moves the target's due time into the past and lets the
 * admission decide as the scheduler's Action does.
 */
export const scheduledRefresh = Effect.fnUntraced(function* scheduledRefresh(
  world: LifecycleWorld,
  target: SeededTarget,
) {
  yield* world.run(
    `UPDATE "channel_publication".refresh_schedule SET next_due_at = now() - interval '1 second' WHERE target_id = $1`,
    [target.targetId],
  );
  return yield* admit(world, target);
});

export const requestRefresh = Effect.fn('Acceptance.requestRefresh')(function* requestRefresh(
  world: LifecycleWorld,
  target: SeededTarget,
) {
  if (target.output === 'SITEMAP') {
    return yield* scheduledRefresh(world, target);
  }
  const { activationEpoch } = yield* stateOf(world, target);
  const requestId = yield* uuid;
  return yield* act(world, target.tenantId, (operations, collector) =>
    operations.requestManualRefresh(
      collector,
      {
        expectedActivationEpoch: ActivationEpochSchema.make(activationEpoch),
        targetId: PublicationTargetIdSchema.make(target.targetId),
      },
      OPERATOR,
      requestId,
    ),
  );
});

/** A manual refresh and the worker run that serves it, with the facts the owners state now. */
export const refresh = Effect.fn('Acceptance.refresh')(function* refresh(
  world: LifecycleWorld,
  target: SeededTarget,
  facts: OwnerFacts,
  options: WorkerRunOptions = {},
) {
  yield* requestRefresh(world, target);
  return yield* workerRun(world, target, buildersOver(world, ownerInputs(facts)), options);
});

/** The Tenant excludes one complete Selection from the feed, or takes the exclusion back. */
export const setExclusion = Effect.fn('Acceptance.setExclusion')(function* setExclusion(
  world: LifecycleWorld,
  target: SeededTarget,
  selection: WorldOffer['selection'],
  excluded: boolean,
) {
  const { currentConfigurationVersion } = yield* stateOf(world, target);
  return yield* act(world, target.tenantId, (operations, collector) =>
    operations.changeExclusion(
      collector,
      {
        excluded,
        expectedConfigurationVersion: ConfigurationVersionSchema.make(currentConfigurationVersion),
        selection,
        targetId: PublicationTargetIdSchema.make(target.targetId),
      },
      OPERATOR,
    ),
  );
});

/** The part names an index lists, in its order. */
export const partNamesOf = (index: string): readonly string[] =>
  childrenNamed(parseXml(index), 'sitemap').map((entry) => {
    const location = textOf(entry, 'loc') ?? '';
    return location.slice(location.lastIndexOf('/') + 1);
  });

/** The addresses a served part lists. */
export const locationsOf = (part: string): readonly string[] =>
  childrenNamed(parseXml(part), 'url').map((entry) => textOf(entry, 'loc') ?? '');

export const documentPath = (target: SeededTarget) => `/channel-publication/public/${target.publicKey}`;
export const partPath = (target: SeededTarget, name: string) => `${documentPath(target)}/parts/${name}`;

export interface Download {
  readonly bytes: Uint8Array;
  readonly headers: Readonly<Record<string, string>>;
  readonly status: number;
  readonly text: string;
}

/** The sitemap index and every part it lists, as served. */
export const sitemapOf = Effect.fnUntraced(function* sitemapOf(
  download: (path: string) => Effect.Effect<Download>,
  target: SeededTarget,
) {
  const index = yield* download(documentPath(target));
  const names = index.status === 200 ? partNamesOf(index.text) : [];
  const parts = yield* Effect.forEach(names, (name) => download(partPath(target, name)), { concurrency: 1 });
  return { index, names, parts };
});

/**
 * An anonymous client of the serving boundary: no session, cookie or other header than the ones a caller states. A body
 * that ends early fails the transfer, so what is returned is a whole answer.
 */
export const serve = Effect.fnUntraced(function* serve(
  world: Pick<LifecycleWorld, 'runtime'>,
  options: { readonly restoreHold?: RestoreHoldLayer } = {},
) {
  const client = yield* servedPublicDocuments(servingLayer(world.runtime, options));
  const download = Effect.fnUntraced(function* download(path: string, headers: Readonly<Record<string, string>> = {}) {
    const response = yield* client
      .execute(HttpClientRequest.get(path).pipe(HttpClientRequest.setHeaders(headers)))
      .pipe(Effect.orDie);
    const bytes = new Uint8Array(yield* response.arrayBuffer.pipe(Effect.orDie));
    return {
      bytes,
      headers: Object.fromEntries(Object.entries(response.headers)),
      status: response.status,
      text: new TextDecoder().decode(bytes),
    } satisfies Download;
  });
  return { client, download };
});

/** The client of a transfer whose reader acts after the first chunk and then goes on reading. */
export const interrupted = Effect.fnUntraced(function* interrupted<Failure, Requirements>(
  client: HttpClient.HttpClient,
  path: string,
  afterFirstChunk: Effect.Effect<unknown, Failure, Requirements>,
) {
  const response = yield* client.get(path).pipe(Effect.orDie);
  const pieces = yield* Ref.make<readonly Uint8Array[]>([]);
  const awaitingFirst = yield* Ref.make(true);
  const ended = yield* response.stream.pipe(
    Stream.tap((chunk) =>
      Effect.gen(function* observeChunk() {
        yield* Ref.update(pieces, (all) => [...all, chunk]);
        if (yield* Ref.getAndSet(awaitingFirst, false)) {
          yield* afterFirstChunk;
        }
      }),
    ),
    Stream.runDrain,
    Effect.exit,
  );
  return { complete: Exit.isSuccess(ended), received: Buffer.concat(yield* Ref.get(pieces)), status: response.status };
});

/** The production builders, held after they built and before the worker stages, until the test releases them. */
const heldBuilders = (
  builders: Layer.Layer<OutputBuilders>,
  reached: Deferred.Deferred<BuildOutcome>,
  release: Deferred.Deferred<boolean>,
) =>
  Layer.effect(
    OutputBuilders,
    OutputBuilders.pipe(
      Effect.map((built) => ({
        build: (request: Parameters<typeof built.build>[0]) =>
          built.build(request).pipe(
            Effect.tap((outcome) => Deferred.succeed(reached, outcome)),
            Effect.tap(() => Deferred.await(release)),
          ),
      })),
    ),
  ).pipe(Layer.provide(builders));

/**
 * The worker run of the requests that are already open, stopped between its build and its staging. Answers the effect
 * that lets it go on and returns its result, and the fiber, so a test can instead end the process mid-build.
 */
export const heldBuild = Effect.fnUntraced(function* heldBuild(
  world: LifecycleWorld,
  target: SeededTarget,
  builders: Layer.Layer<OutputBuilders>,
  options: WorkerRunOptions = {},
) {
  const reached = yield* Deferred.make<BuildOutcome>();
  const release = yield* Deferred.make<boolean>();
  const fiber = yield* workerRun(world, target, heldBuilders(builders, reached, release), options).pipe(
    Effect.forkScoped,
  );
  const built = yield* Deferred.await(reached);
  return { built, fiber, release: Deferred.succeed(release, true).pipe(Effect.andThen(Fiber.join(fiber))) };
});

/** A requested refresh whose worker run is held between its build and its staging. */
export const heldRun = Effect.fnUntraced(function* heldRun(
  world: LifecycleWorld,
  target: SeededTarget,
  facts: OwnerFacts,
) {
  yield* requestRefresh(world, target);
  return yield* heldBuild(world, target, buildersOver(world, ownerInputs(facts)));
});

export const deactivate = Effect.fn('Acceptance.deactivate')(function* deactivate(
  world: LifecycleWorld,
  target: SeededTarget,
  expectedActivationEpoch?: number,
) {
  const epoch = expectedActivationEpoch ?? (yield* stateOf(world, target)).activationEpoch;
  const output = target.output === 'SITEMAP' ? yield* Effect.die('a sitemap is not deactivated here') : target.output;
  return yield* act(world, target.tenantId, (operations, _refreshes, withdrawals) =>
    operations.deactivateFeed(
      withdrawals,
      {
        expectedActivationEpoch: ActivationEpochSchema.make(epoch),
        output,
        targetId: PublicationTargetIdSchema.make(target.targetId),
      },
      OPERATOR,
    ),
  );
});

/** A statement of an owner that something a target of the application depends on changed. */
export const ownerSignal = Effect.fn('Acceptance.ownerSignal')(function* ownerSignal(
  world: LifecycleWorld,
  tenantId: string,
  input: Pick<InvalidationInput, 'owner' | 'reason' | 'storefrontApplicationId'>,
) {
  const signalKey = yield* uuid;
  const observedAt = yield* DateTime.nowAsDate;
  return yield* world.inTenant(tenantId, (transaction) =>
    invalidationIntakeOver(transaction).record(refreshCollector(), {
      ...input,
      observedAt,
      principalId: OPERATOR,
      signalKey,
    }),
  );
});

export const sha256Of = (bytes: Uint8Array) =>
  Digest.Digest.pipe(Effect.flatMap((digest) => digest.digestHex(Digest.sha256, bytes)));
