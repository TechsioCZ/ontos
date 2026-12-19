import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import { readAnswer } from '@app/core-runtime/sdk/read';
import type { NoAccessQuestions, NoReadCalls, ReadRunContext } from '@app/core-runtime/sdk/read';
import { Effect } from 'effect';

import type { ProjectionMarketPersistence } from '../persistence/market-resolution-persistence.ts';
import type { ProjectionMarketTupleRequest, ProjectionSnapshotInput } from '../services/projection-market-tuple.ts';

/** The only workload a projection tuple read answers: Customer Context's seller-scoped discovery build. */
const discoveryBuildFactsWorkload = 'commerce.customer-context.discovery-build-facts';

export type ProjectionMarketRunContext = Pick<
  ReadRunContext<ProjectionMarketPersistence, NoReadCalls, NoAccessQuestions>,
  'scope' | 'transaction'
>;

/** One Channel's projection tuple read: its declaration, entrypoint, resolver and Current outcome. */
export interface ProjectionMarketTupleReadSpec<Outcome extends { readonly outcome: string }> {
  readonly currentOutcome: Outcome['outcome'];
  readonly declarationKey: string;
  readonly entrypointKey: string;
  readonly resolve: (request: ProjectionMarketTupleRequest, snapshot: ProjectionSnapshotInput) => Outcome;
}

/**
 * The run of one Channel's projection tuple read. Only the verified Customer Context build worker, scoped to the
 * requested seller of its own Tenant and admitted for exactly this read's declaration and entrypoint, is answered:
 * an assertion issued for the other Channel's read is refused. Every refusal comes before any owner row is read.
 */
export const runProjectionMarketTuple = Effect.fn('ProjectionMarketTupleRun.runProjectionMarketTuple')(function* run<
  const Outcome extends { readonly outcome: string },
>(
  read: ProjectionMarketTupleReadSpec<Outcome>,
  request: ProjectionMarketTupleRequest,
  context: ProjectionMarketRunContext,
) {
  const { legalEntityId, tenantId } = context.scope;
  const workload = readVerifiedGatewayWorkload(context.scope);
  if (
    workload?.workloadKey !== discoveryBuildFactsWorkload ||
    workload.declarationKey !== read.declarationKey ||
    workload.entrypointKey !== read.entrypointKey ||
    workload.sourceAppId !== 'commerce-customer-context' ||
    workload.sourceMode !== 'worker' ||
    workload.jobKey !== 'commerce.search.run-search-projection-work' ||
    workload.recovery !== undefined ||
    request.storefrontRef.tenantId !== tenantId ||
    request.marketRef.tenantId !== tenantId ||
    request.sellingLegalEntityRef.tenantId !== tenantId ||
    request.sellingLegalEntityRef.resourceId !== legalEntityId
  ) {
    return yield* new ReadPermissionDenied({
      code: 'read_permission_denied',
      reason: 'The exact Market projection tuple requires the seller-scoped Customer Context build workload',
    });
  }
  const result = yield* context.transaction((services) =>
    services.load(request).pipe(
      Effect.map((snapshot) => read.resolve(request, snapshot)),
      Effect.mapError(({ reason }) => new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason })),
    ),
  );
  return readAnswer(result, { resultCount: result.outcome === read.currentOutcome ? 1 : 0 });
});
