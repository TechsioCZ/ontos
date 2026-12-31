import { observeRuntimeJob } from '@app/core-runtime/observability/runtime-jobs';
import { forkBackgroundWork } from '@app/core-runtime/runtime/background-work';
import { matchOutboxMessages, repeatWithIdleBackoff } from '@app/core-runtime';
import type {
  ApplicationCompositionAuthorityError,
  MatchOutboxMessagesInput,
  OutboxRuntime,
  OutboxMatchResult,
  PersistenceFailure,
  OutboxWorkerDescriptorError,
} from '@app/core-runtime';
import { Effect, Layer } from 'effect';

import { installedModuleCatalog } from './installed-module-catalog.ts';
import type { ShellInstalledModuleCatalog, ShellInstalledCatalog } from './installed-module-catalog.ts';

export type InstalledOutboxMatch<Requirements = OutboxRuntime> = (
  input: MatchOutboxMessagesInput,
) => Effect.Effect<
  OutboxMatchResult,
  ApplicationCompositionAuthorityError | PersistenceFailure | OutboxWorkerDescriptorError,
  Requirements
>;

/** One explicit provenance seam from the validated installed catalog into Core matching. */
export function matchInstalledOutboxMessagesOnce(
  catalog: ShellInstalledCatalog,
): Effect.Effect<
  OutboxMatchResult,
  ApplicationCompositionAuthorityError | PersistenceFailure | OutboxWorkerDescriptorError,
  OutboxRuntime
>;
export function matchInstalledOutboxMessagesOnce<Requirements>(
  catalog: ShellInstalledCatalog,
  match: InstalledOutboxMatch<Requirements>,
): Effect.Effect<
  OutboxMatchResult,
  ApplicationCompositionAuthorityError | PersistenceFailure | OutboxWorkerDescriptorError,
  Requirements
>;
export function matchInstalledOutboxMessagesOnce<Requirements>(
  catalog: ShellInstalledCatalog,
  match?: InstalledOutboxMatch<Requirements>,
) {
  const input = { compositionRevision: catalog.composition.revision };
  return match === undefined ? matchOutboxMessages(input) : match(input);
}

/**
 * Runs Core matching in the Shell/Core process. Failures are observable but never prevent
 * authentication or other unrelated Shell capabilities from starting.
 */
const installedOutboxMatcherTick = installedModuleCatalog.pipe(
  Effect.flatMap((catalog) => matchInstalledOutboxMessagesOnce(catalog)),
  Effect.tap((result) =>
    result.messagesMatched > 0
      ? Effect.annotateLogs(Effect.logInfo('Installed Outbox catalog matching completed'), {
          deliveriesCreated: result.deliveriesCreated,
          messagesMatched: result.messagesMatched,
        })
      : Effect.void,
  ),
  Effect.matchEffect({
    onFailure: (error) =>
      Effect.annotateLogs(Effect.logError('Installed Outbox catalog matching failed'), { errorTag: error._tag }).pipe(
        Effect.as(false),
      ),
    onSuccess: (result) => Effect.succeed(result.messagesMatched > 0),
  }),
);

/** A match that found messages is followed at once; idle matching backs off from 1 s to 2 s. */
export const INSTALLED_OUTBOX_MATCH_INTERVAL_MS = 1000;

const installedOutboxMatcherLoop = repeatWithIdleBackoff(
  installedOutboxMatcherTick.pipe(observeRuntimeJob('outbox-match')),
  INSTALLED_OUTBOX_MATCH_INTERVAL_MS,
);

export const InstalledOutboxMatcherLive: Layer.Layer<never, never, OutboxRuntime | ShellInstalledModuleCatalog> =
  installedOutboxMatcherLoop.pipe(forkBackgroundWork('shell-super-app'), Layer.effectDiscard);
