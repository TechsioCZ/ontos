import { Effect, Fiber, Request, RequestResolver, Semaphore } from 'effect';
import type { Schema } from 'effect';

import type { ConsentCurrentResolution } from '../../shared/domain/privacy-consent-decision.ts';
import type { PrivacyLegalBasisAssignmentSchema } from '../../shared/domain/privacy-legal-basis.ts';
import type {
  IntendedProcessingScope,
  StandingInterventionUse,
} from '../../shared/domain/privacy-processing-eligibility.ts';
import type { PrivacyOperationPersistenceError } from './privacy-operation-repository.ts';

/** One intake envelope carries at most this many items, so one batch covers it. */
const ELIGIBILITY_FACTS_BATCH_SIZE = 16;

type StoredRecord = Schema.Schema.Type<typeof Schema.Unknown>;

/** Stored facts of one eligibility evaluation, before the shared evaluator validates them. */
export interface EligibilityFacts {
  readonly applicabilityRows: readonly { readonly decisionId: string; readonly record: StoredRecord }[];
  readonly basisHistory: readonly (typeof PrivacyLegalBasisAssignmentSchema.Type)[];
  readonly consentResolution: ConsentCurrentResolution;
  readonly interventionRows: readonly { readonly record: StoredRecord }[];
}

export interface EligibilityFactsQuery {
  readonly decisionRef: string;
  readonly intendedScope: IntendedProcessingScope;
  readonly standing: StandingInterventionUse | undefined;
}

type FactsEffect<A> = Effect.Effect<A, PrivacyOperationPersistenceError>;

class EligibilityFactsRequest extends Request.Class<
  { readonly query: EligibilityFactsQuery },
  EligibilityFacts,
  PrivacyOperationPersistenceError
> {}

const completeEntries = (
  entries: readonly Request.Entry<EligibilityFactsRequest>[],
  results: readonly FactsEffect<EligibilityFacts>[],
): Effect.Effect<void> =>
  Effect.forEach(
    results,
    (result, index) => {
      const entry = entries[index];
      return entry === undefined ? Effect.void : Request.completeEffect(entry, result);
    },
    { concurrency: 1, discard: true },
  );

interface RunningBatch {
  readonly fiber: Fiber.Fiber<unknown, unknown>;
  readonly waiting: Set<EligibilityFactsRequest>;
}

/**
 * Coalesces concurrent evaluations of one repository instance. Nothing is retained after a batch completes.
 *
 * `load` returns one effect per query, in query order, so an undecodable record fails only the evaluation that read it.
 */
export const batchEligibilityFacts = (
  load: (queries: readonly EligibilityFactsQuery[]) => FactsEffect<readonly FactsEffect<EligibilityFacts>[]>,
): ((query: EligibilityFactsQuery) => FactsEffect<EligibilityFacts>) => {
  // One batch reads at a time: evaluations that arrive meanwhile collect into the next batch.
  const gate = Semaphore.makeUnsafe(1);
  const running = new Map<EligibilityFactsRequest, RunningBatch>();

  const resolver = RequestResolver.make<EligibilityFactsRequest>((entries) =>
    Effect.withFiber((fiber) => {
      const batch: RunningBatch = { fiber, waiting: new Set(entries.map(({ request }) => request)) };
      for (const { request } of entries) {
        running.set(request, batch);
      }
      return gate
        .withPermit(
          load(entries.map(({ request }) => request.query)).pipe(
            Effect.flatMap((results) => completeEntries(entries, results)),
          ),
        )
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              for (const { request } of entries) {
                running.delete(request);
              }
            }),
          ),
        );
    }),
  ).pipe(
    RequestResolver.setDelayEffect(gate.withPermit(Effect.yieldNow)),
    RequestResolver.batchN(ELIGIBILITY_FACTS_BATCH_SIZE),
  );

  // Effect runs a batch on a detached fiber. It must stop before its last caller unwinds, otherwise its remaining
  // statements would reach the connection after the transaction ended.
  const release = (request: EligibilityFactsRequest): Effect.Effect<void> =>
    Effect.suspend(() => {
      const batch = running.get(request);
      if (batch === undefined) {
        return Effect.void;
      }
      batch.waiting.delete(request);
      return batch.waiting.size === 0 ? Fiber.interrupt(batch.fiber) : Effect.void;
    });

  return (query) =>
    Effect.suspend(() => {
      const request = new EligibilityFactsRequest({ query });
      return Effect.request(request, resolver).pipe(Effect.onInterrupt(() => release(request)));
    });
};
