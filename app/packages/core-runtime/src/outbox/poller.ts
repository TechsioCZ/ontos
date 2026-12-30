import { Config, ConfigProvider, Duration, Effect, Schedule, Schema } from 'effect';

import type { AnyOutboxWorkerRegistration, OutboxWorkerRequirements, OutboxWorkerSubscription } from './definition.ts';
import { OutboxPollerConfigError } from './errors.ts';
import type { OutboxWorkerDescriptorError } from './errors.ts';
import type { ActiveApplicationCompositionUnavailableError } from '../modules/active-application-composition-errors.ts';
import type { OutboxWorkerHealth } from './health.ts';
import { observeJob, observeRuntimeJob } from '../observability/runtime-jobs.ts';
import { runOutboxCycle } from './runtime.ts';
import type { OutboxCycleError, OutboxCycleResult, OutboxRuntime, RunOutboxCycleInput } from './runtime.ts';

const DEFAULT_MAX_DELIVERIES = 100;
const DEFAULT_POLL_INTERVAL_MS = 1000;
type OutboxAdmissionError = ActiveApplicationCompositionUnavailableError | OutboxWorkerDescriptorError;
type OutboxAdmittedCycleError = OutboxCycleError | OutboxAdmissionError;
type OutboxPollingRequirements<Registration extends AnyOutboxWorkerRegistration, RunnerRequirements> =
  | OutboxRuntime
  | RunnerRequirements
  | OutboxWorkerRequirements<Registration>;

interface OutboxPollingEnvironment {
  readonly OUTBOX_WORKER_MAX_DELIVERIES?: string;
  readonly OUTBOX_WORKER_POLL_INTERVAL_MS?: string;
  readonly OUTBOX_WORKER_PROCESS_IDENTITY?: string;
}

export interface OutboxPollingConfig {
  readonly claimOwner: string;
  readonly maxDeliveries: number;
  readonly pollIntervalMs: number;
}

export interface ParseOutboxPollingConfigInput {
  /** One prefix per polling loop hosted by this process; each loop claims under its own owner. */
  readonly claimOwnerPrefixes: readonly string[];
  readonly defaultProcessIdentity: string;
  readonly environment?: OutboxPollingEnvironment;
}

export interface RunOutboxPollingLoopInput<
  Registration extends AnyOutboxWorkerRegistration = AnyOutboxWorkerRegistration,
> {
  readonly admitComposition: Effect.Effect<string, OutboxAdmissionError>;
  /** Receives the composition revision of every successful cycle, after health records the success. */
  readonly admitted?: (compositionRevision: string) => Effect.Effect<void>;
  readonly config: OutboxPollingConfig;
  readonly health?: Pick<OutboxWorkerHealth, 'cycleFailed' | 'cycleSucceeded'>;
  readonly registrations: readonly Registration[];
  readonly subscriptions: readonly OutboxWorkerSubscription[];
}

export type OutboxCycleRunner<
  Registration extends AnyOutboxWorkerRegistration = AnyOutboxWorkerRegistration,
  RunnerRequirements = OutboxRuntime,
> = (
  input: RunOutboxCycleInput<Registration>,
) => Effect.Effect<OutboxCycleResult, OutboxCycleError, RunnerRequirements | OutboxWorkerRequirements<Registration>>;

const configError = (reason: string): OutboxPollerConfigError =>
  new OutboxPollerConfigError({ code: 'outbox_poller_config_invalid', reason });

const EmptyConfigValue = Schema.Trim.pipe(Schema.decodeTo(Schema.Literal('')));
const ProcessIdentityOverride = Schema.Trim.check(Schema.isMaxLength(200));
const ClaimOwnerPrefix = Schema.String.check(Schema.isMinLength(1));
const ClaimOwner = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

const boundedIntegerConfig = (key: string, fallback: number, minimum: number, maximum: number): Config.Config<number> =>
  Config.schema(
    Schema.Union([
      EmptyConfigValue,
      Schema.Trim.check(Schema.isPattern(/^\d+$/u)).pipe(
        Schema.decodeTo(Schema.FiniteFromString),
        Schema.check(Schema.isInt()),
        Schema.check(Schema.isBetween({ maximum, minimum })),
      ),
    ]),
    key,
  ).pipe(
    Config.withDefault(fallback),
    Config.map((value) => (value === '' ? fallback : value)),
  );

const pollingConfig = (defaultProcessIdentity: string) =>
  Config.all({
    maxDeliveries: boundedIntegerConfig('OUTBOX_WORKER_MAX_DELIVERIES', DEFAULT_MAX_DELIVERIES, 1, 1000),
    pollIntervalMs: boundedIntegerConfig('OUTBOX_WORKER_POLL_INTERVAL_MS', DEFAULT_POLL_INTERVAL_MS, 10, 3_600_000),
    processIdentity: Config.schema(ProcessIdentityOverride, 'OUTBOX_WORKER_PROCESS_IDENTITY').pipe(
      Config.withDefault(defaultProcessIdentity),
      Config.map((value) => (value === '' ? defaultProcessIdentity : value)),
    ),
  });

const pollingConfigFailure = ({ message }: { readonly message: string }) => configError(message);

const requireDistinctPrefixes = (claimOwnerPrefixes: readonly string[]) => {
  if (claimOwnerPrefixes.length === 0) {
    return Effect.fail(configError('An Outbox Worker process must host at least one polling loop'));
  }
  const duplicate = claimOwnerPrefixes.find((prefix, index) => claimOwnerPrefixes.indexOf(prefix) !== index);
  return duplicate === undefined
    ? Effect.void
    : Effect.fail(configError(`Outbox Worker claim owner prefix ${duplicate} is hosted more than once`));
};

/**
 * Process-wide settings are read once. The process identity only ever fills the suffix of a claim
 * owner, so every hosted loop keeps its own `${prefix}:${processIdentity}` owner and no environment
 * value can make two loops in one process claim under the same identity.
 */
export const parseOutboxPollingConfig = ({
  claimOwnerPrefixes,
  defaultProcessIdentity,
  environment,
}: ParseOutboxPollingConfigInput): Effect.Effect<readonly OutboxPollingConfig[], OutboxPollerConfigError> => {
  const config = pollingConfig(defaultProcessIdentity);
  const decoded = environment === undefined ? config : config.parse(ConfigProvider.fromUnknown(environment));

  const configs = decoded.pipe(
    Effect.flatMap(({ maxDeliveries, pollIntervalMs, processIdentity }) =>
      Effect.forEach(
        claimOwnerPrefixes,
        (prefix) =>
          Schema.decodeEffect(ClaimOwnerPrefix)(prefix).pipe(
            Effect.flatMap((validPrefix) => Schema.decodeEffect(ClaimOwner)(`${validPrefix}:${processIdentity}`)),
            Effect.map((claimOwner) => Object.freeze({ claimOwner, maxDeliveries, pollIntervalMs })),
          ),
        { concurrency: 1 },
      ),
    ),
    Effect.mapError(pollingConfigFailure),
  );
  return requireDistinctPrefixes(claimOwnerPrefixes).pipe(Effect.andThen(configs));
};

interface AdmittedCycle {
  readonly compositionRevision: string;
  readonly result: OutboxCycleResult;
}

const hasActivity = (result: OutboxCycleResult): boolean =>
  result.messagesMatched > 0 || result.deliveriesCreated > 0 || result.claimed > 0;

/**
 * Whether the next poll may follow at once. A cycle whose every claimed delivery failed paces like an idle one, so a
 * handler that keeps failing under a zero initial retry backoff waits at least one interval between attempts instead
 * of repolling hot until its last attempt.
 */
const foundWork = (result: OutboxCycleResult): boolean =>
  hasActivity(result) && !(result.failed > 0 && result.succeeded === 0);

/** Idle polling settles at no more than this multiple of the configured interval (2 s at the 1 s default). */
const IDLE_BACKOFF_FACTOR = 2;
/** The streak at which idle polling has settled; a longer one paces the same. */
const SETTLED_IDLE_STREAK = 2;

/**
 * The wait before the next poll. A poll that found work is followed at once, so a burst drains without pauses. The
 * first poll that found nothing (or failed) waits the configured interval. Every further one waits for the boundary
 * {@link IDLE_BACKOFF_FACTOR} intervals after the start of the current interval of the clock: more than one interval,
 * at most {@link IDLE_BACKOFF_FACTOR}. Idle loops of one host so poll at the same instants and share one answer (see
 * `OutboxDueBoard`). This is idle pacing only: the retry delay of a failed delivery is its `available_at`, written by
 * the repository, and is not affected.
 */
const nextPollDelayMs = (idleStreak: number, pollIntervalMs: number, now: number): number => {
  if (idleStreak <= 0) {
    return 0;
  }
  return idleStreak < SETTLED_IDLE_STREAK
    ? pollIntervalMs
    : pollIntervalMs * IDLE_BACKOFF_FACTOR - (now % pollIntervalMs);
};

/** The idle pacing as a Schedule over each poll's answer to "did this poll find work". */
const idleBackoffSchedule = (pollIntervalMs: number): Schedule.Schedule<number, boolean> =>
  Schedule.fromStep(
    Effect.sync(() => {
      let idleStreak = 0;
      return (now: number, found: boolean) => {
        idleStreak = found ? 0 : Math.min(idleStreak + 1, SETTLED_IDLE_STREAK);
        const step: [number, Duration.Duration] = [
          idleStreak,
          Duration.millis(nextPollDelayMs(idleStreak, pollIntervalMs, now)),
        ];
        return Effect.succeed(step);
      };
    }),
  );

/** Runs `poll` forever; it reports whether it found work, which resets the idle wait to nothing. */
export const repeatWithIdleBackoff = <Failure, Requirements>(
  poll: Effect.Effect<boolean, Failure, Requirements>,
  pollIntervalMs: number,
): Effect.Effect<void, Failure, Requirements> =>
  Effect.repeat(poll, idleBackoffSchedule(pollIntervalMs)).pipe(Effect.asVoid);

export function runOutboxPollingLoop<Registration extends AnyOutboxWorkerRegistration>(
  input: RunOutboxPollingLoopInput<Registration>,
): Effect.Effect<void, never, OutboxRuntime | OutboxWorkerRequirements<Registration>>;
export function runOutboxPollingLoop<Registration extends AnyOutboxWorkerRegistration, RunnerRequirements>(
  input: RunOutboxPollingLoopInput<Registration>,
  runCycle: OutboxCycleRunner<Registration, RunnerRequirements>,
): Effect.Effect<void, never, RunnerRequirements | OutboxWorkerRequirements<Registration>>;
export function runOutboxPollingLoop<Registration extends AnyOutboxWorkerRegistration, RunnerRequirements>(
  input: RunOutboxPollingLoopInput<Registration>,
  runCycle?: OutboxCycleRunner<Registration, RunnerRequirements>,
): Effect.Effect<void, never, OutboxPollingRequirements<Registration, RunnerRequirements>> {
  const cycle: Effect.Effect<
    AdmittedCycle,
    OutboxAdmittedCycleError,
    OutboxPollingRequirements<Registration, RunnerRequirements>
  > = input.admitComposition.pipe(
    Effect.flatMap(
      (
        compositionRevision,
      ): Effect.Effect<
        AdmittedCycle,
        OutboxCycleError,
        OutboxPollingRequirements<Registration, RunnerRequirements>
      > => {
        const cycleInput = {
          claimOwner: input.config.claimOwner,
          compositionRevision,
          maxDeliveries: input.config.maxDeliveries,
          registrations: input.registrations,
          subscriptions: input.subscriptions,
        };
        const result: Effect.Effect<
          OutboxCycleResult,
          OutboxCycleError,
          OutboxPollingRequirements<Registration, RunnerRequirements>
        > = runCycle === undefined ? runOutboxCycle(cycleInput) : runCycle(cycleInput);
        return result.pipe(Effect.map((cycleResult) => ({ compositionRevision, result: cycleResult })));
      },
    ),
  );
  const tick = observeJob(cycle, 'outbox-poll', { result: (result) => ({ batchSize: result.result.claimed }) }).pipe(
    Effect.tap(() => input.health?.cycleSucceeded ?? Effect.void),
    Effect.tap(({ compositionRevision }) => input.admitted?.(compositionRevision) ?? Effect.void),
    Effect.tap(({ result }) =>
      hasActivity(result)
        ? Effect.annotateLogs(Effect.logInfo('Outbox polling cycle completed'), {
            claimed: result.claimed,
            dead: result.dead,
            deliveriesCreated: result.deliveriesCreated,
            failed: result.failed,
            messagesMatched: result.messagesMatched,
            retried: result.retried,
            succeeded: result.succeeded,
          })
        : Effect.void,
    ),
    Effect.matchEffect({
      onFailure: (error) =>
        Effect.all(
          [
            input.health?.cycleFailed ?? Effect.void,
            Effect.annotateLogs(Effect.logError('Outbox polling cycle failed'), {
              errorTag: error._tag,
            }),
          ],
          { concurrency: 1 },
        ).pipe(Effect.as(false)),
      onSuccess: ({ result }) => Effect.succeed(foundWork(result)),
    }),
  );

  return repeatWithIdleBackoff(
    tick.pipe(
      observeRuntimeJob(
        'outbox-poll',
        input.registrations.map((registration) => registration.descriptor.workerKey).join(','),
      ),
    ),
    input.config.pollIntervalMs,
  );
}
