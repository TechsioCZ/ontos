import { OperationContextUnavailable, requireModuleOperation } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Array as EffectArray, Effect, Option, Result, Schema } from 'effect';

import type {
  EnsureRetailCustomerProfilePayload,
  EnsureRetailCustomerProfileResult,
} from '../../shared/actions/ensure-retail-customer-profile.ts';
import { EnsureRetailCustomerProfileRejected } from '../../shared/actions/ensure-retail-customer-profile.ts';
import type {
  EnsureRetailCustomerProfilesBulkPayload,
  EnsureRetailCustomerProfilesBulkResult,
} from '../../shared/actions/ensure-retail-customer-profiles-bulk.ts';
import type {
  CustomerProfilePartySourceReference,
  CustomerProfileSourceAssertion,
} from '../../shared/domain/customer-profile-source.ts';
import { CommerceSourceProcessingEligibility } from '../integrations/source-processing-eligibility.ts';
import { CommerceSourceProfileOwnerProof } from '../integrations/source-profile-owner-proof.ts';
import { sourceSyncProcessingSelected } from '../integrations/source-sync-processing.ts';
import { ProfilePersistenceDependencyFailure } from '../persistence/profile-persistence.ts';
import type { ProfilePersistenceServices } from '../persistence/profile-persistence.ts';
import { sourceProfileEffectPrivacyRequest, sourceProfileItemEnsureServices } from '../profile-service-factory.ts';
import type { PreparedSourceProfileAnswers, SourceProfileEnsureRequirements } from '../profile-service-factory.ts';
import { stableRevision } from '../stable-revision.ts';
import { SourceProfileItemSavepoints } from './source-profile-item-savepoints.service.ts';

/** The declared owner calls of a bulk source command: the single command's two and their set forms. */
export interface SourceProfileBulkRequirements extends SourceProfileEnsureRequirements {
  readonly admissions: string;
  readonly privacySet: string;
}
type BulkItem = EnsureRetailCustomerProfilesBulkPayload['items'][number];
type BulkAnswer = EnsureRetailCustomerProfilesBulkResult['items'][number];
type ServiceOf<Tag extends { readonly Service: unknown }> = Tag['Service'];
type Proof = ServiceOf<typeof CommerceSourceProfileOwnerProof>;
type Privacy = ServiceOf<typeof CommerceSourceProcessingEligibility>;
type AdmittedParty = Effect.Success<ReturnType<Proof['retail']>>;

/** One item that names its source inside the caller's own Tenant and company; any other item is refused unasked. */
interface AskedItem {
  readonly partyRef: EnsureRetailCustomerProfilePayload['subject']['partyRef'];
  readonly partySourceReference: CustomerProfilePartySourceReference;
  readonly revision: string;
  readonly source: CustomerProfileSourceAssertion;
}

interface AskedItems {
  readonly items: readonly AskedItem[];
  readonly requirements: SourceProfileBulkRequirements;
  readonly scope: OperationalScope;
}

/** How many items one owner is asked about at a time where no set call can answer for them all. */
const ITEM_QUESTION_CONCURRENCY = 4;

/**
 * The invocation id the Profile rows of one item carry: the items of a bulk call share one Core invocation, so each gets
 * an id of its own that only this invocation and this item can have.
 */
const itemInvocationId = (actionInvocationId: string, itemKey: string): string => {
  const digest = stableRevision({ actionInvocationId, itemKey });
  const variant = ['8', '9', 'a', 'b'][Number.parseInt(digest[16] ?? '0', 16) % 4] ?? '8';
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
};

const itemRevision = ({ itemKey, payload }: BulkItem) => stableRevision({ itemKey, payload });

const askedItems = (scope: OperationalScope, items: readonly BulkItem[]): readonly AskedItem[] =>
  items.flatMap((item) => {
    const { partySourceReference, source, subject } = item.payload;
    return source !== undefined &&
      partySourceReference !== undefined &&
      subject.partyRef.tenantId === scope.tenantId &&
      subject.sellingLegalEntityRef.tenantId === scope.tenantId &&
      subject.sellingLegalEntityRef.resourceId === scope.legalEntityId
      ? [{ partyRef: subject.partyRef, partySourceReference, revision: itemRevision(item), source }]
      : [];
  });

const dependencyFailure = (cause: unknown) =>
  Object.defineProperty(
    new ProfilePersistenceDependencyFailure({ reason: 'Current source owner authority is unavailable' }),
    'cause',
    { configurable: true, value: cause },
  );

/** Nothing was decided about any item, so the whole call may be sent again. */
const callUnavailable = (cause?: unknown) =>
  Object.defineProperty(
    new EnsureRetailCustomerProfileRejected({
      code: 'DEPENDENCY_UNAVAILABLE',
      reason: 'Current source owner authority is unavailable',
      retryable: true,
    }),
    'cause',
    { configurable: true, value: cause },
  );

/**
 * The current Party admission of every item. The set call answers for all of them or for none, so when it does not
 * answer each item is asked about alone: one that Party cannot admit keeps its own failure and no other's.
 */
const admittedParties = Effect.fn('SourceProfileBulkItems.admittedParties')(function* admittedParties(
  proof: Proof,
  { items, requirements, scope }: AskedItems,
) {
  const admittedAlone = ({ partyRef, partySourceReference, source }: AskedItem) =>
    requireModuleOperation(requirements.person).pipe(
      Effect.mapError(dependencyFailure),
      Effect.andThen(proof.retail(scope, partyRef, source, partySourceReference, requirements.person)),
    );
  const admittedTogether = Effect.gen(function* admittedTogether() {
    yield* requireModuleOperation(requirements.admissions).pipe(Effect.mapError(dependencyFailure));
    const admissions = yield* proof.admissionSet(
      scope,
      items.map(({ partyRef, partySourceReference }) => ({ kind: 'RETAIL', partyRef, partySourceReference })),
      requirements.admissions,
    );
    const parties = admissions.flatMap((admission) => (admission.kind === 'RETAIL' ? [admission.proof] : []));
    return parties.length === items.length
      ? parties.map((party): Result.Result<AdmittedParty, ProfilePersistenceDependencyFailure> => Result.succeed(party))
      : yield* dependencyFailure('Party answered another set');
  });
  return yield* admittedTogether.pipe(
    Effect.catchTag('ProfilePersistenceDependencyFailure', () =>
      Effect.forEach(items, (item) => admittedAlone(item).pipe(Effect.result), {
        concurrency: ITEM_QUESTION_CONCURRENCY,
      }),
    ),
  );
});

/**
 * Privacy's decision about creating each Profile. A source-sync decision needs nothing but the request, so one set call
 * gives them all; a standing decision may need a proof of its own and is asked for alone, as Privacy requires.
 */
const createDecisions = Effect.fn('SourceProfileBulkItems.createDecisions')(function* createDecisions(
  privacy: Privacy,
  { items, requirements, scope }: AskedItems,
) {
  const requests = items.map(({ partyRef, partySourceReference, source }) => ({
    ...sourceProfileEffectPrivacyRequest(source, { kind: 'PARTY', resourceId: partyRef.resourceId }, 'PROFILE_CREATE'),
    partySourceReference,
  }));
  if (requests.length === 0) {
    return [];
  }
  if (yield* sourceSyncProcessingSelected.pipe(Effect.mapError(callUnavailable))) {
    yield* requireModuleOperation(requirements.privacySet).pipe(Effect.mapError(callUnavailable));
    const decisions = yield* privacy
      .checkSet(scope, requests, requirements.privacySet)
      .pipe(Effect.mapError(callUnavailable));
    return decisions.length === requests.length ? decisions : yield* callUnavailable('Privacy answered another set');
  }
  return yield* Effect.forEach(
    requests,
    (request) =>
      requireModuleOperation(requirements.privacy).pipe(
        Effect.andThen(privacy.check(scope, request, requirements.privacy)),
        Effect.result,
      ),
    { concurrency: ITEM_QUESTION_CONCURRENCY },
  );
});

/**
 * Asks both owners everything a bulk source command foreseeably needs, before its transaction and the register's lock:
 * the Party admissions first, then Privacy about the admitted customers only. The answers are kept per exact item.
 */
export const prepareSourceProfileAnswers = Effect.fn('SourceProfileBulkItems.prepare')(function* prepare(
  scope: OperationalScope,
  items: readonly BulkItem[],
  requirements: SourceProfileBulkRequirements,
) {
  const prepared = new Map<string, PreparedSourceProfileAnswers>();
  const asked = askedItems(scope, items);
  if (asked.length > 0) {
    const sourcePrivacy = yield* Effect.serviceOption(CommerceSourceProcessingEligibility);
    const sourceProof = yield* Effect.serviceOption(CommerceSourceProfileOwnerProof);
    if (Option.isNone(sourcePrivacy) || Option.isNone(sourceProof)) {
      return yield* callUnavailable();
    }
    const parties = EffectArray.zip(
      asked,
      yield* admittedParties(sourceProof.value, { items: asked, requirements, scope }),
    );
    const [admitted, notAdmitted] = EffectArray.partition(parties, ([item, party]) =>
      Result.isSuccess(party) && party.success.outcome === 'CURRENT_PARTY_RESOLVED'
        ? Result.succeed({ item, party })
        : Result.fail({ item, party }),
    );
    for (const { item, party } of notAdmitted) {
      prepared.set(item.revision, {
        party: Effect.fromResult(party),
        privacy: Effect.fail(dependencyFailure('unasked')),
      });
    }
    const decisions = yield* createDecisions(sourcePrivacy.value, {
      items: admitted.map(({ item }) => item),
      requirements,
      scope,
    });
    for (const [{ item, party }, decision] of EffectArray.zip(admitted, decisions)) {
      prepared.set(item.revision, {
        party: Effect.fromResult(party),
        privacy: Effect.fromResult(decision).pipe(Effect.mapError(dependencyFailure), Effect.asVoid),
      });
    }
  }
  const answers: ReadonlyMap<string, PreparedSourceProfileAnswers> = prepared;
  return answers;
});

/** An item nobody was asked about: the single command's own checks refuse it before either answer is needed. */
const unprepared: PreparedSourceProfileAnswers = {
  party: Effect.fail(dependencyFailure('unasked')),
  privacy: Effect.fail(dependencyFailure('unasked')),
};

/** One item as the single command runs it: its payload, the id its rows carry and its own Ensure services. */
export interface SourceProfileBulkAttempt {
  readonly actionInvocationId: string;
  readonly payload: EnsureRetailCustomerProfilePayload;
  readonly services: ProfilePersistenceServices['ensureRetailCustomerProfile'];
}
export type RunSourceProfileBulkItems = <Failure, Requirements>(
  actionInvocationId: string,
  items: readonly BulkItem[],
  attempt: (item: SourceProfileBulkAttempt) => Effect.Effect<EnsureRetailCustomerProfileResult, Failure, Requirements>,
) => Effect.Effect<readonly BulkAnswer[], Failure | EnsureRetailCustomerProfileRejected, Requirements>;

/** One item's end as its answer; a failure that is not the single command's own rejection ends the call. */
const answerItem = Effect.fn('SourceProfileBulkItems.answer')(function* answerItem<Failure>(
  itemKey: string,
  end: Result.Result<EnsureRetailCustomerProfileResult, Failure>,
): Effect.fn.Return<BulkAnswer, Failure> {
  if (Result.isSuccess(end)) {
    return { itemKey, outcome: 'COMPLETED', result: end.success };
  }
  const { failure } = end;
  if (!Schema.is(EnsureRetailCustomerProfileRejected)(failure)) {
    return yield* Effect.fail(failure);
  }
  if (!failure.retryable) {
    return { itemKey, outcome: 'REFUSED', refusal: failure };
  }
  yield* Effect.logWarning('An item of a bulk Profile command was rolled back', { code: failure.code, itemKey });
  return { itemKey, outcome: 'UNAVAILABLE' };
});

/**
 * Each register the items name is locked once, before the first item, and every item then runs in its own savepoint with
 * the answers prepared for it. A call that settled no item fails with the first item's own rejection, so nothing is
 * committed under its key.
 */
export const sourceProfileBulkItemsForTransaction = Effect.fn('SourceProfileBulkItems.forTransaction')(
  function* forTransaction(
    transaction: Pick<ScopedTransactionExecutor, 'invoke'>,
    scope: OperationalScope,
    requirements: SourceProfileBulkRequirements,
    prepared: ReadonlyMap<string, PreparedSourceProfileAnswers>,
  ) {
    const { legalEntityId } = scope;
    if (legalEntityId === undefined) {
      return yield* new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'Customer Profile persistence requires a trusted Legal Entity scope',
      });
    }
    const savepoints = yield* SourceProfileItemSavepoints;
    const sourcePrivacy = yield* Effect.serviceOption(CommerceSourceProcessingEligibility);
    const run: RunSourceProfileBulkItems = Effect.fn('SourceProfileBulkItems.run')(function* run<Failure, Requirements>(
      actionInvocationId: string,
      items: readonly BulkItem[],
      attempt: (
        item: SourceProfileBulkAttempt,
      ) => Effect.Effect<EnsureRetailCustomerProfileResult, Failure, Requirements>,
    ) {
      const ended = yield* savepoints
        .attemptEach(
          scope.tenantId,
          items.flatMap(({ payload: { source } }) => (source === undefined ? [] : [source])),
          items,
          (item) =>
            attempt({
              actionInvocationId: itemInvocationId(actionInvocationId, item.itemKey),
              payload: item.payload,
              services: sourceProfileItemEnsureServices(
                transaction,
                { ...scope, legalEntityId },
                prepared.get(itemRevision(item)) ?? unprepared,
                { requirements, sourcePrivacy },
              ),
            }),
        )
        .pipe(
          Effect.catchTag('ProfilePersistenceDependencyFailure', (cause) =>
            Effect.fail(
              Object.defineProperty(
                new EnsureRetailCustomerProfileRejected({
                  code: 'PERSISTENCE_UNAVAILABLE',
                  reason: cause.reason,
                  retryable: true,
                }),
                'cause',
                { configurable: true, value: cause },
              ),
            ),
          ),
        );
      const answers = yield* Effect.forEach(
        EffectArray.zip(items, ended),
        ([{ itemKey }, end]) => answerItem(itemKey, end),
        { concurrency: 1 },
      );
      const [first] = ended;
      if (first !== undefined && Result.isFailure(first) && answers.every(({ outcome }) => outcome === 'UNAVAILABLE')) {
        return yield* Effect.fail(first.failure);
      }
      return answers;
    });
    return run;
  },
);
