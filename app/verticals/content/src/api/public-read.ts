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
  /** Storefront's answer for a context it was asked about; absent where it was not asked. */
  readonly storefront?: StorefrontVerification | undefined;
  /** The registration the owner confirmed; a Storefront's own determinations are read for it alone. */
  readonly storefrontApplicationId?: string | undefined;
  readonly target: ContentScope;
}

const readDenied = (reason: string) => new ReadPermissionDenied({ code: 'read_permission_denied', reason });

/** How one read differs from the published reads, whose rules are the narrow default. */
export interface ReadAdmissionRules {
  /**
   * The read is for a person alone: the company the person selected is accepted, to narrow another owner's answer, and
   * the storefront client reads no channel or Storefront context of it.
   */
  readonly personOnly?: true;
}

/**
 * The current answer of the Storefront owner about one application and channel of the trusted Tenant, asked through the
 * read's declared call with no transaction open. An owner that cannot answer is a retryable failure and never an empty
 * one, and an owner that refuses the requester is a refusal.
 */
const confirmedByOwner = Effect.fnUntraced(function* confirmedByOwner(
  target: Exclude<ContentScope, { readonly kind: 'TENANT' }>,
  storefrontAppId: string,
  { tenantId }: OperationalScope,
  askStorefront: StorefrontRead['call'],
) {
  const { confirm } = yield* StorefrontContextVerifier;
  const confirmation = yield* confirm({ channel: target.channel, storefrontAppId, tenantId }, { call: askStorefront });
  if (confirmation.verification === 'OWNER_UNAVAILABLE') {
    return yield* contentReadUnavailable();
  }
  if (confirmation.verification === 'NOT_PERMITTED') {
    return yield* readDenied('The Storefront owner does not permit this requester');
  }
  const admitted: AdmittedContext = { storefront: confirmation.verification, target };
  if (confirmation.verification !== 'ELIGIBLE') {
    return admitted;
  }
  const { nextApplicabilityBoundary, storefrontApplicationId } = confirmation;
  return { ...admitted, nextApplicabilityBoundary, storefrontApplicationId };
});

/**
 * Which context may be answered, decided before anything is looked up, so a refusal is the same for existing and
 * missing targets.
 *
 * The storefront client reads the Tenant context under a credential that names the Tenant alone. A channel or
 * Storefront context is its to read only under a verified assertion that carries its trusted Storefront and the
 * registration Shell found it bound to: it may name no other application, and the owner confirms that application for
 * the channel on every read, page and continuation. A confirmation of another registration of the same id refuses it.
 * A person reads without a company, as every Tenant-level operation requires; a Storefront context is confirmed with
 * its owner for a person too.
 */
export const admittedContext = Effect.fn('ContentPublicRead.admit')(function* admit(
  context: RequestContext,
  run: PublicReadRun,
  askStorefront: StorefrontRead['call'],
  { personOnly }: ReadAdmissionRules = {},
) {
  const target = targetOfContext(context);
  const { legalEntityId, trustedStorefrontId, trustedStorefrontResourceId } = run.scope;
  const machine =
    target.kind !== 'TENANT' &&
    (yield* run.transaction((services) => answerableOrUnavailable(services.storefrontClient)));
  if (!machine) {
    if (legalEntityId !== undefined && personOnly !== true) {
      return yield* readDenied('This context is read without a company');
    }
    if (target.kind === 'STOREFRONT') {
      return yield* confirmedByOwner(target, target.storefrontAppId, run.scope, askStorefront);
    }
    const admitted: AdmittedContext = { target };
    return admitted;
  }
  if (personOnly === true || trustedStorefrontId === undefined || trustedStorefrontResourceId === undefined) {
    return yield* readDenied('This client may read the Tenant context only');
  }
  if (target.kind === 'STOREFRONT' && String(target.storefrontAppId) !== trustedStorefrontId) {
    return yield* readDenied('This client may read its own Storefront only');
  }
  const admitted = yield* confirmedByOwner(target, trustedStorefrontId, run.scope, askStorefront);
  if (
    admitted.storefrontApplicationId !== undefined &&
    admitted.storefrontApplicationId !== trustedStorefrontResourceId
  ) {
    return yield* readDenied('This client is bound to another registration of its Storefront');
  }
  return admitted;
});

/**
 * The same admission for the set and the change feed, which have no outcome to answer with: a channel or Storefront its
 * owner does not confirm as Current is no context of theirs.
 */
export const admittedCollectionContext = (
  context: RequestContext,
  run: PublicReadRun,
  askStorefront: StorefrontRead['call'],
  rules?: ReadAdmissionRules,
) =>
  admittedContext(context, run, askStorefront, rules).pipe(
    Effect.filterOrFail(({ storefront }) => storefront !== 'NOT_ELIGIBLE', contentRecordNotFound),
  );
