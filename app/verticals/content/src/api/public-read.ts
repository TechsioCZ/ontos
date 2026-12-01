import { targetOfContext } from '@app/content-contracts/scope';
import type { ContentScope, RequestContext } from '@app/content-contracts/scope';
import { ReadPermissionDenied, ReadPolicyDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import type { TransactionAborted } from '@app/core-runtime/sdk';
import { Effect } from 'effect';

import type { StorefrontVerification } from '../domain/resolution.ts';
import { StorefrontContextVerifier } from '../integrations/storefront-context-verifier.ts';
import type { StorefrontRead } from '../integrations/storefront-context-verifier.ts';
import type { PublishedContentQueries } from '../services/published-content-query.service.ts';
import { answerableOrUnavailable, contentReadUnavailable, contentRecordNotFound } from './read-failures.ts';

/** A refusal that carries a stable reason code and no text. */
export const publicReadRefused = (policyReasonCode: string, httpStatus: 409 | 422, reason: string) =>
  new ReadPolicyDenied({ code: 'read_policy_denied', httpStatus, policyReasonCode, reason });

/** What admitting a context needs of a read's own run: one transaction at a time, and the trusted Tenant. */
export interface PublicReadRun {
  readonly scope: OperationalScope;
  readonly transaction: <Value, Failure, Requirements>(
    body: (services: Pick<PublishedContentQueries, 'storefrontClient'>) => Effect.Effect<Value, Failure, Requirements>,
  ) => Effect.Effect<Value, Failure | TransactionAborted, Requirements>;
}

export interface AdmittedContext {
  /** Until when the owner says its confirmation of a Storefront context holds; absent when it states no limit. */
  readonly nextApplicabilityBoundary?: string | undefined;
  /** Storefront's answer for a Storefront context; absent for every other. */
  readonly storefront?: StorefrontVerification | undefined;
  readonly target: ContentScope;
}

const readDenied = (reason: string) => new ReadPermissionDenied({ code: 'read_permission_denied', reason });

/**
 * Which context may be answered, decided before anything is looked up, so a refusal is the same for existing and
 * missing targets.
 *
 * The machine client's credential is bound to a Tenant only, so it is admitted for the Tenant context alone.
 * A Storefront context is answered only while its owner confirms it, asked through the read's declared call with no
 * transaction open; the answer is what the resolution rules take. An owner that cannot answer is a retryable failure
 * and never an empty one, and an owner that refuses the requester is a refusal.
 */
export const admittedContext = Effect.fn('ContentPublicRead.admit')(function* admit(
  context: RequestContext,
  run: PublicReadRun,
  askStorefront: StorefrontRead['call'],
) {
  const target = targetOfContext(context);
  const admitted: AdmittedContext = { target };
  if (target.kind === 'TENANT') {
    return admitted;
  }
  const machine = yield* run.transaction((services) => answerableOrUnavailable(services.storefrontClient));
  if (machine) {
    return yield* readDenied('This client may read the Tenant context only');
  }
  if (target.kind === 'CHANNEL') {
    return admitted;
  }
  const { confirm } = yield* StorefrontContextVerifier;
  const confirmation = yield* confirm(
    { channel: target.channel, storefrontAppId: target.storefrontAppId, tenantId: run.scope.tenantId },
    { call: askStorefront },
  );
  if (confirmation.verification === 'OWNER_UNAVAILABLE') {
    return yield* contentReadUnavailable();
  }
  if (confirmation.verification === 'NOT_PERMITTED') {
    return yield* readDenied('The Storefront owner does not permit this requester');
  }
  return confirmation.verification === 'ELIGIBLE'
    ? {
        ...admitted,
        nextApplicabilityBoundary: confirmation.nextApplicabilityBoundary,
        storefront: confirmation.verification,
      }
    : { ...admitted, storefront: confirmation.verification };
});

/**
 * The same admission for the set and the change feed, which have no outcome to answer with: a Storefront its owner does
 * not confirm as Current for the channel is no context of theirs.
 */
export const admittedCollectionContext = (
  context: RequestContext,
  run: PublicReadRun,
  askStorefront: StorefrontRead['call'],
) =>
  admittedContext(context, run, askStorefront).pipe(
    Effect.filterOrFail(({ storefront }) => storefront !== 'NOT_ELIGIBLE', contentRecordNotFound),
  );
