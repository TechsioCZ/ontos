import { targetOfContext } from '@app/content-contracts/scope';
import type { ContentPublication, ContentScope, RequestContext } from '@app/content-contracts/scope';
import { ReadPermissionDenied, ReadPolicyDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import type { TransactionAborted } from '@app/core-runtime/sdk';
import { Effect } from 'effect';

import type { StorefrontVerification } from '../domain/resolution.ts';
import { StorefrontContextVerifier } from '../integrations/storefront-context-verifier.ts';
import type { StorefrontContext, StorefrontRead } from '../integrations/storefront-context-verifier.ts';
import { PUBLICATION_WORKLOAD } from '../services/published-content-query.service.ts';
import type { PublishedContentQueries } from '../services/published-content-query.service.ts';
import { answerableOrUnavailable, contentReadUnavailable, contentRecordNotFound } from './read-failures.ts';

/** A refusal that carries a stable reason code and no text. */
export const publicReadRefused = (policyReasonCode: string, httpStatus: 409 | 422, reason: string) =>
  new ReadPolicyDenied({ code: 'read_policy_denied', httpStatus, policyReasonCode, reason });

/** What admitting a context needs of a read's own run: one transaction at a time, and the trusted Tenant. */
export interface PublicReadRun {
  readonly scope: OperationalScope;
  readonly transaction: <Value, Failure, Requirements>(
    body: (services: Pick<PublishedContentQueries, 'admittedMachines'>) => Effect.Effect<Value, Failure, Requirements>,
  ) => Effect.Effect<Value, Failure | TransactionAborted, Requirements>;
}

export interface AdmittedContext {
  /** Until when the owner says its confirmation of a Storefront context holds; absent when it states no limit. */
  readonly nextApplicabilityBoundary?: string | undefined;
  /** The publication Channel Publication was admitted for; absent for every other caller. */
  readonly publication?: ContentPublication;
  /** Storefront's answer for a context it was asked about; absent where it was not asked. */
  readonly storefront?: StorefrontVerification | undefined;
  /** The registration the owner confirmed; a Storefront's own determinations are read for it alone. */
  readonly storefrontApplicationId?: string | undefined;
  readonly target: ContentScope;
}

const readDenied = (reason: string) => new ReadPermissionDenied({ code: 'read_permission_denied', reason });

/**
 * How one read differs from the published reads, whose rules are the narrow default. A read is for a person alone, or
 * it is declared for Channel Publication's workload and passes the publication its request names (none, when it names
 * none): a read that is not declared for that workload passes neither.
 */
export type ReadAdmissionRules =
  | {
      /**
       * The read is for a person alone: the company the person selected is accepted, to narrow another owner's answer,
       * and the storefront client reads no channel or Storefront context of it.
       */
      readonly personOnly: true;
      readonly publication?: never;
    }
  | { readonly personOnly?: never; readonly publication?: ContentPublication | undefined };

/** Core admits no workload on a read that is not declared for one, so its Tenant context needs no look at how. */
const NO_MACHINE = { publicationWorkload: false, storefrontClient: false };

/**
 * The current answer of the Storefront owner about one application and channel of the trusted Tenant, asked through the
 * read's declared call with no transaction open. An owner that cannot answer is a retryable failure and never an empty
 * one, and an owner that refuses the requester is a refusal.
 */
const askedOwner = Effect.fnUntraced(function* askedOwner(
  channel: StorefrontContext['channel'],
  storefrontAppId: string,
  { tenantId }: OperationalScope,
  askStorefront: StorefrontRead['call'],
) {
  const { confirm } = yield* StorefrontContextVerifier;
  const confirmation = yield* confirm({ channel, storefrontAppId, tenantId }, { call: askStorefront });
  if (confirmation.verification === 'OWNER_UNAVAILABLE') {
    return yield* contentReadUnavailable();
  }
  if (confirmation.verification === 'NOT_PERMITTED') {
    return yield* readDenied('The Storefront owner does not permit this requester');
  }
  return confirmation.verification === 'ELIGIBLE'
    ? { ...confirmation, verification: 'ELIGIBLE' as const }
    : { verification: 'NOT_ELIGIBLE' as const };
});

/** The owner's answer about a Storefront context, as the resolution rules take it. */
const confirmedByOwner = Effect.fnUntraced(function* confirmedByOwner(
  target: Exclude<ContentScope, { readonly kind: 'TENANT' }>,
  storefrontAppId: string,
  scope: OperationalScope,
  askStorefront: StorefrontRead['call'],
) {
  const confirmation = yield* askedOwner(target.channel, storefrontAppId, scope, askStorefront);
  const admitted: AdmittedContext = { storefront: confirmation.verification, target };
  if (confirmation.verification !== 'ELIGIBLE') {
    return admitted;
  }
  const { nextApplicabilityBoundary, storefrontApplicationId } = confirmation;
  return { ...admitted, nextApplicabilityBoundary, storefrontApplicationId };
});

const PUBLICATION_APP = 'channel-publication';

/** Exactly the registered worker delivery of Channel Publication, for the Tenant and no company or Storefront. */
const isPublicationBuild = (scope: OperationalScope) => {
  const workload = readVerifiedGatewayWorkload(scope);
  return (
    workload !== undefined &&
    workload.workloadKey === PUBLICATION_WORKLOAD &&
    workload.sourceAppId === PUBLICATION_APP &&
    workload.sourceMode === 'worker' &&
    workload.recovery === undefined &&
    scope.legalEntityId === undefined &&
    scope.trustedStorefrontId === undefined
  );
};

const namesContextOf = (publication: ContentPublication, target: ContentScope) =>
  (target.kind === 'TENANT' || target.channel === publication.channel) &&
  (target.kind !== 'STOREFRONT' || target.storefrontAppId === publication.storefrontAppId);

/**
 * What Channel Publication is admitted to (#2230): the exact target it names, of the publication it names, while the
 * owner confirms that very application and publishes the channel to anyone. Every read, page and continuation asks
 * again. Anything less is no context of that publication, for the Tenant context too.
 */
const admittedForPublication = Effect.fnUntraced(function* admittedForPublication(
  target: ContentScope,
  run: PublicReadRun,
  askStorefront: StorefrontRead['call'],
  publication: ContentPublication | undefined,
) {
  if (!isPublicationBuild(run.scope)) {
    return yield* readDenied('Only the registered build of Channel Publication reads for a publication');
  }
  if (publication === undefined || !namesContextOf(publication, target)) {
    return yield* readDenied('A publication reads the context of the publication it names');
  }
  const confirmation = yield* askedOwner(publication.channel, publication.storefrontAppId, run.scope, askStorefront);
  if (
    confirmation.verification !== 'ELIGIBLE' ||
    confirmation.storefrontApplicationId !== publication.storefrontApplicationId ||
    confirmation.publicPublicationChannels?.includes(publication.channel) !== true
  ) {
    const refused: AdmittedContext = { publication, storefront: 'NOT_ELIGIBLE', target };
    return refused;
  }
  const admitted: AdmittedContext = {
    nextApplicabilityBoundary: confirmation.nextApplicabilityBoundary,
    publication,
    storefront: 'ELIGIBLE',
    storefrontApplicationId: confirmation.storefrontApplicationId,
    target,
  };
  return admitted;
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
 * its owner for a person too. A system workload, and any holder of Channel Publication's workload binding however it
 * called, is judged by the publication rule alone, on a read declared for that workload: neither of the rules above
 * ever admits it.
 */
export const admittedContext = Effect.fn('ContentPublicRead.admit')(function* admit(
  context: RequestContext,
  run: PublicReadRun,
  askStorefront: StorefrontRead['call'],
  rules: ReadAdmissionRules = {},
) {
  const target = targetOfContext(context);
  const { legalEntityId, trustedStorefrontId, trustedStorefrontResourceId } = run.scope;
  const { personOnly } = rules;
  const { publicationWorkload, storefrontClient } =
    'publication' in rules || target.kind !== 'TENANT'
      ? yield* run.transaction((services) => answerableOrUnavailable(services.admittedMachines))
      : NO_MACHINE;
  if ('publication' in rules && (publicationWorkload || run.scope.authMethod === 'system')) {
    return yield* admittedForPublication(target, run, askStorefront, rules.publication);
  }
  const machine = target.kind !== 'TENANT' && storefrontClient;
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
 * Admits a published read and answers it. A Tenant context that names no publication asks no owner, so it is admitted
 * in the very transaction that answers it; any other context is admitted first, as its owner is asked with none open.
 */
export const answeredInContext = Effect.fn('ContentPublicRead.answer')(function* answerInContext<
  Services extends Pick<PublishedContentQueries, 'admittedMachines'>,
  Answer,
  Failure,
  Requirements,
>(
  { context, publication }: { readonly context: RequestContext; readonly publication?: ContentPublication | undefined },
  run: {
    readonly scope: OperationalScope;
    readonly transaction: <Value, Refusal, Needs>(
      body: (services: Services) => Effect.Effect<Value, Refusal, Needs>,
    ) => Effect.Effect<Value, Refusal | TransactionAborted, Needs>;
  },
  askStorefront: StorefrontRead['call'],
  answer: (admitted: AdmittedContext, services: Services) => Effect.Effect<Answer, Failure, Requirements>,
) {
  const rules = { publication };
  if (publication === undefined && targetOfContext(context).kind === 'TENANT') {
    return yield* run.transaction((services) =>
      admittedContext(context, { scope: run.scope, transaction: (body) => body(services) }, askStorefront, rules).pipe(
        Effect.flatMap((admitted) => answer(admitted, services)),
      ),
    );
  }
  const admitted = yield* admittedContext(context, run, askStorefront, rules);
  return yield* run.transaction((services) => answer(admitted, services));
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
