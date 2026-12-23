import { Clock, Duration, Effect, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { HttpClient } from 'effect/http';

import { issueApiKeyGatewayContext } from '../../packages/shared-contracts/src/gateway-context-api-key.ts';
import { GatewayContextRequestSchema } from '../../packages/shared-contracts/src/gateway-context.ts';
import { RequestSearchProjectionWorkPayloadSchema } from '../../verticals/commerce-search/shared/actions/request-search-projection-work.ts';
import type { ProjectionStatus } from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import { executeRequestSearchProjectionWorkWithAuthorization } from '../../verticals/commerce-search/src/api/request-search-projection-work-action-client.ts';
import { executeSearchProjectionStatusWithAuthorization } from '../../verticals/commerce-search/src/api/search-projection-status-client.ts';
import { describeFailure, ownerRefused } from '../search-local/outcomes.mts';
import type { HarnessPhase, HarnessStepError } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import { decodePayload } from '../search-local/session.mts';
import type { OwnerCallContext, StaffSession } from '../search-local/session.mts';
import { readJson } from './config.mts';
import { SHELL_API } from './http.mts';
import { check, needOnDev, record } from './report.mts';
import { idempotencyKey } from './seed.mts';

/*
 * Commerce Search's projection as an operator drives it on DEV (#1697, #1701, #1702, #1707): one governed Action asks
 * for projection work on a storefront tuple (`request-search-projection-work`: REBUILD builds the tuple's slices again
 * from an empty generation by traversing Catalog from ROOT, RECOVER fences the whole seller, closes every serving lane
 * and rebuilds every slice), and one read reports the seller's slices, lanes and runs (`search-projection-status`).
 * Search admits the Action only from an integration Principal bound to the `commerce.search.discovery-projection`
 * workload, authenticated by its managed API key; a staff session is refused. The status is read as demo-owner in the
 * selling company. Whether a slice serves again is judged from that read, never assumed from elapsed time.
 */

const OWNER_PHASE: HarnessPhase = 'storefront';
const SEARCH = 'commerce-search';
const SHELL = 'shell-super-app';
const STATUS_INTERVAL = Duration.seconds(2);
const nonEmpty = Schema.String.check(Schema.isMinLength(1));

export const PROJECTION_KEY_NEED =
  'An integration Principal of the OntOS Demo tenant bound to the commerce.search.discovery-projection workload with a ' +
  'managed API key, the only caller Search admits for request-search-projection-work (ENROLL, REBUILD, RECONCILE, RECOVER); its key ' +
  'written to ~/.config/ontos-dev/search-projection-key.json (600: {"apiKey": "…"}).';

export const ProjectionKeyFileSchema = Schema.Struct({ apiKey: Schema.RedactedFromValue(nonEmpty) });

/** The projection integration key, read inside the run and never printed; MISSING when DEV has none yet. */
export const readProjectionKey = (path: string) =>
  Effect.gen(function* projectionKey() {
    const step = 'search projection integration key';
    const read = yield* readJson(step, path, ProjectionKeyFileSchema, true);
    if (read.reason === 'absent') {
      yield* record(
        check('config', step, 'MISSING', { expected: 'the DEV projection integration key file', fields: { path } }),
      );
      yield* needOnDev(PROJECTION_KEY_NEED);
    }
    if (read.reason !== 'read') {
      return Option.none<Redacted.Redacted>();
    }
    yield* record(check('config', step, 'PASS', { fields: { path } }));
    return Option.some(read.value.apiKey);
  });

/** The storefront tuple a projection request names. */
export interface ProjectionTuple {
  readonly languageTag: string;
  readonly marketId: string;
  readonly storefrontAppId: string;
}

export const ProjectionWorkKindSchema = Schema.Literals(['ENROLL', 'REBUILD', 'RECONCILE', 'RECOVER']);
export type ProjectionWorkKind = typeof ProjectionWorkKindSchema.Type;

/** What an operator call may need from the run: HTTP and fresh correlation ids. */
type OperatorCall<A> = Effect.Effect<A, HarnessStepError, HttpClient.HttpClient | SecureRandom.SecureRandom>;

/** Commerce Search's projection as the drills use it. */
export interface ProjectionOperator {
  /** Queues work on the tuple; answers Search's request id. */
  readonly request: (kind: ProjectionWorkKind, step: string) => OperatorCall<string>;
  readonly status: OperatorCall<ProjectionStatus>;
}

const newId = SecureRandom.SecureRandom.use((random) => random.uuidV4());

/**
 * The live operator: the integration key asks for the work in the selling company's context, demo-owner reads the
 * status there. Every request has its own run-stable idempotency key, so a rerun of the run replays it.
 */
export const liveProjectionOperator = (input: {
  readonly apiKey: Redacted.Redacted;
  readonly legalEntityId: string;
  readonly runId: string;
  readonly session: StaffSession;
  readonly tuple: ProjectionTuple;
}): ProjectionOperator => {
  const { apiKey, legalEntityId, session, tuple } = input;
  const integrationContext = (step: string) =>
    Effect.gen(function* issueIntegrationContext() {
      const context = yield* issueApiKeyGatewayContext(
        { audience: SEARCH, compositionRevision: session.compositionRevision, legalEntityId },
        { apiKey, baseUrl: `${session.shellOrigin}${SHELL_API}`, requestCorrelation: yield* newId },
      ).pipe(Effect.mapError(() => ownerRefused(OWNER_PHASE, step, SHELL, 'gateway issuance failed')));
      return {
        baseUrl: new URL(context.apiBaseUrl, session.shellOrigin).toString(),
        compositionRevision: context.compositionRevision,
        credential: Redacted.make(`Bearer ${context.token}`),
      } satisfies OwnerCallContext;
    });
  const step = 'search projection status';
  return {
    request: (kind, requestStep) =>
      governedAction({
        audience: SEARCH,
        candidate: { kind, ...tuple },
        context: integrationContext(requestStep),
        execute: executeRequestSearchProjectionWorkWithAuthorization,
        idempotencyKey: idempotencyKey({ runId: input.runId }, `projection ${requestStep}`),
        phase: OWNER_PHASE,
        schema: RequestSearchProjectionWorkPayloadSchema,
        session,
        step: requestStep,
      }).pipe(Effect.map(({ requestId }) => String(requestId))),
    status: Effect.gen(function* readStatus() {
      const payload = yield* decodePayload(OWNER_PHASE, step, SHELL, GatewayContextRequestSchema, {
        audience: SEARCH,
        compositionRevision: session.compositionRevision,
        legalEntityId,
      });
      const context = yield* session.client.gatewayContext
        .issueGatewayContext({ payload })
        .pipe(Effect.mapError((error) => ownerRefused(OWNER_PHASE, step, SHELL, describeFailure(error))));
      return yield* executeSearchProjectionStatusWithAuthorization({}, `Bearer ${context.token}`, yield* newId, {
        baseUrl: new URL(context.apiBaseUrl, session.shellOrigin).toString(),
        compositionRevision: context.compositionRevision,
      }).pipe(Effect.mapError((error) => ownerRefused(OWNER_PHASE, step, SEARCH, describeFailure(error))));
    }),
  };
};

type Slice = ProjectionStatus['slices'][number];

/** Which slices a drill waits for: the tuple's own, or every slice of the seller (a RECOVER fences them all). */
export type SettleScope = { readonly kind: 'seller' } | { readonly kind: 'tuple'; readonly tuple: ProjectionTuple };

export const inScope = (scope: SettleScope) => (slice: Slice) =>
  scope.kind === 'seller' ||
  (slice.languageTag === scope.tuple.languageTag &&
    slice.marketId === scope.tuple.marketId &&
    slice.storefrontAppId === scope.tuple.storefrontAppId);

/** Every run the status names: what existed before a request, so a run after it is told apart without a clock. */
export const knownRuns = (status: ProjectionStatus): ReadonlySet<string> =>
  new Set(status.slices.flatMap(({ runs }) => runs.map(({ runId }) => runId)));

/**
 * A slice serves again from work begun after the request: ACTIVE, READY, a serving lane, no run still open, and a run
 * the status did not name before the request that ACTIVATED that very lane.
 */
export const servesAgain = (slice: Slice, before: ReadonlySet<string>) =>
  slice.state === 'ACTIVE' &&
  slice.freshness === 'READY' &&
  slice.servingLaneId !== undefined &&
  slice.runs.every(({ status }) => status !== 'RUNNING') &&
  slice.runs.some(
    ({ laneId, runId, status }) => !before.has(runId) && status === 'ACTIVATED' && laneId === slice.servingLaneId,
  );

/** What one status read says about the slices of the scope since the request. */
export interface SettleReading {
  /** Runs begun since the request that were abandoned (an incomplete build that never served). */
  readonly abandoned: number;
  /** A run begun since the request is still open. */
  readonly running: boolean;
  readonly runningOwners: readonly string[];
  readonly served: number;
  readonly slices: number;
}

export const readSettle = (
  status: ProjectionStatus,
  scope: SettleScope,
  before: ReadonlySet<string>,
): SettleReading => {
  const slices = status.slices.filter((slice) => slice.state !== 'RETIRED' && inScope(scope)(slice));
  const recent = slices.flatMap(({ runs }) => runs.filter(({ runId }) => !before.has(runId)));
  return {
    abandoned: recent.filter(({ status: state }) => state === 'ABANDONED').length,
    running: recent.some(({ status: state }) => state === 'RUNNING'),
    runningOwners: recent.flatMap(({ failure, status: state }) =>
      state === 'RUNNING' && failure?.owner !== undefined ? [failure.owner] : [],
    ),
    served: slices.filter((slice) => servesAgain(slice, before)).length,
    slices: slices.length,
  };
};

export const isSettled = (reading: SettleReading) => reading.slices > 0 && reading.served === reading.slices;

/** The status reads of one wait: whether a run was seen open, and how the last read ended. */
export interface SettleOutcome {
  readonly attempts: number;
  readonly elapsedMs: number;
  readonly last: Option.Option<SettleReading>;
  /** Status reads Search refused or did not answer. */
  readonly refused: number;
  readonly sawRunning: boolean;
  readonly settled: boolean;
}

/** Reads the status every two seconds until every slice of the scope serves again or the bound passes. */
export const awaitSettled = (
  operator: ProjectionOperator,
  scope: SettleScope,
  before: ReadonlySet<string>,
  timeout: Duration.Duration,
  until: (reading: SettleReading) => boolean = isSettled,
) =>
  Effect.gen(function* settle() {
    const started = yield* Clock.currentTimeMillis;
    let attempts = 0;
    let refused = 0;
    let sawRunning = false;
    let last = Option.none<SettleReading>();
    for (;;) {
      attempts += 1;
      const status = yield* Effect.option(operator.status);
      if (Option.isNone(status)) {
        refused += 1;
      } else {
        const reading = readSettle(status.value, scope, before);
        sawRunning ||= reading.running;
        last = Option.some(reading);
        if (until(reading)) {
          const elapsedMs = (yield* Clock.currentTimeMillis) - started;
          return { attempts, elapsedMs, last, refused, sawRunning, settled: true } satisfies SettleOutcome;
        }
      }
      const elapsedMs = (yield* Clock.currentTimeMillis) - started;
      if (elapsedMs + Duration.toMillis(STATUS_INTERVAL) >= Duration.toMillis(timeout)) {
        return { attempts, elapsedMs, last, refused, sawRunning, settled: false } satisfies SettleOutcome;
      }
      yield* Effect.sleep(STATUS_INTERVAL);
    }
  });

export const settleFields = (outcome: SettleOutcome) => ({
  abandoned: Option.match(outcome.last, { onNone: () => null, onSome: ({ abandoned }) => abandoned }),
  attempts: outcome.attempts,
  elapsedMs: Math.round(outcome.elapsedMs),
  refusedReads: outcome.refused,
  sawRunning: outcome.sawRunning,
  served: Option.match(outcome.last, { onNone: () => null, onSome: ({ served }) => served }),
  slices: Option.match(outcome.last, { onNone: () => null, onSome: ({ slices }) => slices }),
});
