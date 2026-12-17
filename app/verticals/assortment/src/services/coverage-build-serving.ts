import type { GuestCoverageBuildResponse } from '@app/assortment-contracts/guest-discovery-coverage';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import {
  readVerifiedGatewayCompositionRevision,
  readVerifiedGatewayWorkload,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { TransactionAborted } from '@app/core-runtime/sdk';
import type { TransactionCapability } from '@app/core-runtime/sdk';
import { readAnswer } from '@app/core-runtime/sdk/read';
import { Effect, Schema } from 'effect';

import { GuestBuildOwnerUnavailable } from '../adapters/guest-build-owner-calls.ts';
import type { GuestBuildTransact } from './guest-coverage-evaluator.ts';

const searchApp = 'commerce-search';
const searchBuildWorkload = 'commerce.search.discovery-projection';
const searchBuildJob = 'commerce.search.run-search-projection-work';

/** The protected build read being served: its access declaration and published operation. */
export interface CoverageBuildOperation {
  readonly declarationKey: string;
  readonly entrypointKey: string;
  /** Who may call it, in the refusal a caller is given. */
  readonly refusal: string;
  readonly schemaVersion: string;
}

/** The only caller: Search's discovery projection worker, verified for exactly this read and this seller. */
const isSearchBuildWorker = (scope: OperationalScope, operation: CoverageBuildOperation): boolean => {
  const workload = readVerifiedGatewayWorkload(scope);
  return (
    scope.authMethod === 'system' &&
    readVerifiedGatewayCompositionRevision(scope) !== undefined &&
    workload !== undefined &&
    workload.workloadKey === searchBuildWorkload &&
    workload.sourceAppId === searchApp &&
    workload.workerKey === searchBuildJob &&
    workload.jobKey === searchBuildJob &&
    workload.sourceMode === 'worker' &&
    workload.recovery === undefined &&
    workload.legalEntityScope === 'required' &&
    workload.legalEntityId !== undefined &&
    workload.legalEntityId === scope.legalEntityId &&
    workload.declarationKey === operation.declarationKey &&
    workload.entrypointKey === operation.entrypointKey &&
    workload.schemaVersion === operation.schemaVersion
  );
};

/** What a build read needs from Core: the verified scope and the seller-scoped local transaction. */
export interface CoverageBuildContext<Transaction> {
  readonly scope: OperationalScope;
  readonly transaction: TransactionCapability<{ readonly transaction: Transaction }>;
}

/** Resolves one build operation against the owners and the coverage store of the read's own transactions. */
export type CoverageBuildResolution<Request, Transaction> = (
  request: Request,
  scope: OperationalScope,
  transact: GuestBuildTransact<Transaction>,
) => Effect.Effect<GuestCoverageBuildResponse, GuestBuildOwnerUnavailable>;

/** Products a STAGED page or part, or a SEALED catch-up, proved positive; nothing else carries Products. */
const resultCount = (answer: GuestCoverageBuildResponse): number =>
  'includedProductRefs' in answer ? answer.includedProductRefs.length : 0;

/**
 * Admits only the verified Search worker for exactly `operation`, then resolves one build operation. Admission precedes
 * every owner call and every statement; a retryable owner, store or transaction failure is a retryable unavailable read.
 */
export const serveCoverageBuild = Effect.fn('AssortmentCoverageBuild.serve')(function* serve<Request, Transaction>(
  operation: CoverageBuildOperation,
  input: Request,
  context: CoverageBuildContext<Transaction>,
  resolve: CoverageBuildResolution<Request, Transaction>,
) {
  const { scope } = context;
  if (!isSearchBuildWorker(scope, operation)) {
    return yield* new ReadPermissionDenied({ code: 'read_permission_denied', reason: operation.refusal });
  }
  const transact: GuestBuildTransact<Transaction> = (work) =>
    context
      .transaction(({ transaction }) => work(transaction))
      .pipe(
        Effect.mapError((failure) =>
          Schema.is(TransactionAborted)(failure)
            ? new GuestBuildOwnerUnavailable({ cause: failure, reason: 'The build transaction was aborted' })
            : failure,
        ),
      );
  const answer = yield* resolve(input, scope, transact).pipe(
    Effect.mapError(({ reason }) => new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason })),
  );
  return readAnswer(answer, { resultCount: resultCount(answer) });
});
