import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import { Effect, Layer } from 'effect';

import {
  acknowledgeProjectionRequests,
  claimRunnerLease,
  readProjectionRequests,
  releaseRunnerLease,
  rotateProjectionRequests,
} from '../run/run-state.ts';

import { RunnerStoreService } from './run.ts';
import type { RunnerStore } from './run.ts';

type Scope = Parameters<(typeof RunnerStoreService.Service)['forScope']>[0];

/**
 * The durable runner queue of one verified seller transaction. Every lease-fenced call passes the
 * delivery's runner to the scoped routines; a lost lease or a foreign row is unavailable, never empty.
 */
export const projectionRunnerStore = ({ routineInvoker }: Scope): RunnerStore => ({
  acknowledge: (input) => acknowledgeProjectionRequests(routineInvoker, input),
  claimLease: (input) =>
    claimRunnerLease(routineInvoker, input).pipe(
      Effect.map((rows) => rows.length === 1),
      Effect.mapError(
        (cause) =>
          new CoreSearchProjectionUnavailable({
            cause,
            code: 'core_search_projection_unavailable',
            reason: 'Projection runner lease could not be claimed',
          }),
      ),
    ),
  readRequests: (runnerId) => readProjectionRequests(routineInvoker, runnerId),
  release: (runnerId) => releaseRunnerLease(routineInvoker, runnerId),
  rotateEnrollment: (input) => rotateProjectionRequests(routineInvoker, input),
});

export const RunnerStoreLive = Layer.succeed(RunnerStoreService, { forScope: projectionRunnerStore });
