import { OperationContextUnavailable, requireModuleOperation, trustedNow } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Array as EffectArray, DateTime, Effect, Option, Result } from 'effect';

import type {
  CreateCounterpartyPurchasingProfilePayload,
  CreateCounterpartyPurchasingProfileResult,
} from '../../shared/actions/create-counterparty-purchasing-profile.ts';
import { CreateCounterpartyPurchasingProfileRejected } from '../../shared/actions/create-counterparty-purchasing-profile.ts';
import type {
  CreateCounterpartyPurchasingProfilesBulkPayload,
  CreateCounterpartyPurchasingProfilesBulkResult,
} from '../../shared/actions/create-counterparty-purchasing-profiles-bulk.ts';
import type {
  CustomerProfilePartySourceReference,
  CustomerProfileSourceAssertion,
} from '../../shared/domain/customer-profile-source.ts';
import { CommerceOrganizationBusinessEligibility } from '../integrations/organization-business-eligibility.ts';
import { CommerceSourceProcessingEligibility } from '../integrations/source-processing-eligibility.ts';
import { CommerceSourceProfileOwnerProof } from '../integrations/source-profile-owner-proof.ts';
import {
  requireSourceSyncProcessingPermit,
  sourceSyncProcessingSelected,
} from '../integrations/source-sync-processing.ts';
import type {
  CounterpartyRoleEligibility,
  ProfilePersistenceDependencyFailure,
  ProfilePersistenceServices,
} from '../persistence/profile-persistence.ts';
import {
  genuineSourceSyncWitness,
  sourceCounterpartyDependencies,
  sourceCounterpartyItemCreateServices,
  sourceCounterpartyPrivacyRequest,
} from '../profile-service-factory.ts';
import type {
  PreparedSourceCounterpartyAnswers,
  SourceCounterpartyOwners,
  SourceCounterpartyRequirements,
} from '../profile-service-factory.ts';
import {
  ITEM_QUESTION_CONCURRENCY,
  itemDependencyFailure,
  itemRevision,
  runSourceProfileItems,
} from './source-profile-item-answers.service.ts';
import { SourceProfileItemSavepoints } from './source-profile-item-savepoints.service.ts';

/** The declared owner calls of the bulk command: the single command's and their set forms. */
export interface SourceCounterpartyBulkRequirements extends SourceCounterpartyRequirements {
  readonly admissions: string;
  readonly privacySet: string;
}
type BulkItem = CreateCounterpartyPurchasingProfilesBulkPayload['items'][number];
type BulkAnswer = CreateCounterpartyPurchasingProfilesBulkResult['items'][number];
type RoleAnswer = Result.Result<CounterpartyRoleEligibility, ProfilePersistenceDependencyFailure>;
type EligibleRole = Extract<CounterpartyRoleEligibility, { readonly outcome: 'ELIGIBLE' }>;

/** One item that names its source inside the caller's own Tenant; any other item is refused unasked. */
interface AskedItem {
  readonly counterpartyResourceId: string;
  readonly partySourceReference: CustomerProfilePartySourceReference;
  readonly payload: CreateCounterpartyPurchasingProfilePayload;
  readonly revision: string;
  readonly source: CustomerProfileSourceAssertion;
}
interface AskedItems {
  readonly items: readonly AskedItem[];
  readonly owners: SourceCounterpartyOwners;
  readonly requirements: SourceCounterpartyBulkRequirements;
  readonly scope: OperationalScope;
}

const askedItems = (scope: OperationalScope, items: readonly BulkItem[]): readonly AskedItem[] =>
  items.flatMap((item) => {
    const { payload } = item;
    const { partySourceReference, source, subject } = payload;
    return source !== undefined &&
      partySourceReference !== undefined &&
      subject.counterpartyRef.tenantId === scope.tenantId
      ? [
          {
            counterpartyResourceId: subject.counterpartyRef.resourceId,
            partySourceReference,
            payload,
            revision: itemRevision(item),
            source,
          },
        ]
      : [];
  });

/** Nothing was decided about any item, so the whole call may be sent again. */
const callUnavailable = (cause?: unknown) =>
  Object.defineProperty(
    new CreateCounterpartyPurchasingProfileRejected({
      code: 'DEPENDENCY_UNAVAILABLE',
      reason: 'Current Counterparty customer-role evidence is unavailable',
      retryable: true,
    }),
    'cause',
    { configurable: true, value: cause },
  );

/** An item nobody was asked about, or whose role is not proved: neither answer lets it be written. */
const unprepared: PreparedSourceCounterpartyAnswers = {
  privacy: Effect.fail(itemDependencyFailure('unasked')),
  role: Effect.fail(itemDependencyFailure('unasked')),
};

/**
 * The current customer role of every item's Counterparty. Party's set call answers for all of them or for none, so when
 * it does not answer each item is asked about alone: one Party cannot admit keeps its own failure and no other's.
 */
const admittedRoles = Effect.fn('SourceCounterpartyBulkItems.admittedRoles')(function* admittedRoles(
  proof: typeof CommerceSourceProfileOwnerProof.Service,
  { items, requirements, scope }: AskedItems,
) {
  const admittedAlone = ({ counterpartyResourceId, partySourceReference, source }: AskedItem) =>
    requireModuleOperation(requirements.role).pipe(
      Effect.mapError(itemDependencyFailure),
      Effect.andThen(
        proof.counterparty(scope, counterpartyResourceId, source, partySourceReference, requirements.role),
      ),
    );
  const admittedTogether = Effect.gen(function* admittedTogether() {
    yield* requireModuleOperation(requirements.admissions).pipe(Effect.mapError(itemDependencyFailure));
    const admissions = yield* proof.admissionSet(
      scope,
      items.map(({ counterpartyResourceId, partySourceReference }) => ({
        counterpartyResourceId,
        kind: 'COUNTERPARTY',
        partySourceReference,
      })),
      requirements.admissions,
    );
    const roles = admissions.flatMap((admission) => (admission.kind === 'COUNTERPARTY' ? [admission.proof] : []));
    return roles.length === items.length
      ? roles.map((role): RoleAnswer => Result.succeed(role))
      : yield* itemDependencyFailure('Party answered another set');
  });
  return yield* admittedTogether.pipe(
    Effect.catchTag('ProfilePersistenceDependencyFailure', () =>
      Effect.forEach(items, (item) => admittedAlone(item).pipe(Effect.result), {
        concurrency: ITEM_QUESTION_CONCURRENCY,
      }),
    ),
  );
});

/** The Counterparty is a customer whose Party is known, so Privacy can be asked about that Party. */
const eligibleRole = (answer: RoleAnswer): Option.Option<EligibleRole & { readonly partyResourceId: string }> => {
  if (Result.isFailure(answer) || answer.success.outcome !== 'ELIGIBLE') {
    return Option.none();
  }
  const { partyResourceId } = answer.success;
  return partyResourceId === undefined ? Option.none() : Option.some({ ...answer.success, partyResourceId });
};

/**
 * Source-sync asks Party and Privacy one question each for all items: a decision needs nothing but the request. The
 * exact permit is part of the role, so an item Privacy does not permit has no proved role, as in the single command.
 */
const sourceSyncAnswers = Effect.fn('SourceCounterpartyBulkItems.sourceSync')(function* sourceSyncAnswers(
  asked: AskedItems,
) {
  const { owners, requirements, scope } = asked;
  if (Option.isNone(owners.sourcePrivacy) || Option.isNone(owners.sourceProof)) {
    return yield* callUnavailable();
  }
  const privacy = owners.sourcePrivacy.value;
  const items = asked.items.filter(({ payload }) => genuineSourceSyncWitness(scope, payload));
  if (items.length === 0) {
    return [];
  }
  const roles = EffectArray.zip(items, yield* admittedRoles(owners.sourceProof.value, { ...asked, items }));
  const eligible = roles.flatMap(([item, answer]) =>
    answer.pipe(
      eligibleRole,
      Option.match({
        onNone: () => [],
        onSome: (role) => [
          { item, request: sourceCounterpartyPrivacyRequest(item.source, role.partyResourceId), role },
        ],
      }),
    ),
  );
  const refused = roles.flatMap(([item, answer]) =>
    answer.pipe(eligibleRole, Option.isNone)
      ? [[item.revision, { ...unprepared, role: Effect.fromResult(answer) }] as const]
      : [],
  );
  if (eligible.length === 0) {
    return refused;
  }
  yield* requireModuleOperation(requirements.privacySet).pipe(Effect.mapError(callUnavailable));
  const decisions = yield* privacy
    .checkSet(
      scope,
      eligible.map(({ request }) => request),
      requirements.privacySet,
    )
    .pipe(Effect.mapError(callUnavailable));
  if (decisions.length !== eligible.length) {
    return yield* callUnavailable('Privacy answered another set');
  }
  const now = DateTime.formatIso(yield* trustedNow.pipe(Effect.mapError(callUnavailable)));
  const permitted = EffectArray.zip(eligible, decisions).map(([{ item, request, role }, decision]) => {
    const proved = Effect.fromResult(decision).pipe(
      Effect.flatMap((authority) => requireSourceSyncProcessingPermit(scope, request, authority, now)),
      Effect.mapError(itemDependencyFailure),
      Effect.map((sourceSyncPermit) => ({ ...role, sourceSyncPermit })),
    );
    return [item.revision, { privacy: Effect.asVoid(proved), role: proved }] as const;
  });
  return [...refused, ...permitted];
});

/**
 * Outside source-sync an organization or a person proves itself with authority of its own, so every item is asked about
 * alone, with the single command's own questions.
 */
const standingAnswers = ({ items, owners, requirements, scope }: AskedItems) => {
  const { resolveSourceCounterpartyRole } = sourceCounterpartyDependencies(scope, owners, requirements);
  return Effect.forEach(
    items,
    Effect.fn('SourceCounterpartyBulkItems.standing')(function* standing(item) {
      const answer = yield* resolveSourceCounterpartyRole(
        { counterpartyResourceId: item.counterpartyResourceId, tenantId: scope.tenantId },
        item.source,
        item.partySourceReference,
        item.payload,
      ).pipe(Effect.result);
      const role = eligibleRole(answer);
      // The organization's own business decision already covers its Party.
      if (Option.isNone(role) || role.value.organizationProof !== undefined || Option.isNone(owners.sourcePrivacy)) {
        return [item.revision, { ...unprepared, role: Effect.fromResult(answer) }] as const;
      }
      const decision = yield* requireModuleOperation(requirements.privacy).pipe(
        Effect.andThen(
          owners.sourcePrivacy.value.check(
            scope,
            sourceCounterpartyPrivacyRequest(item.source, role.value.partyResourceId),
            requirements.privacy,
          ),
        ),
        Effect.mapError(itemDependencyFailure),
        Effect.asVoid,
        Effect.result,
      );
      return [item.revision, { privacy: Effect.fromResult(decision), role: Effect.fromResult(answer) }] as const;
    }),
    { concurrency: ITEM_QUESTION_CONCURRENCY },
  );
};

const sourceOwners = Effect.all(
  {
    organizationBusiness: Effect.serviceOption(CommerceOrganizationBusinessEligibility),
    sourcePrivacy: Effect.serviceOption(CommerceSourceProcessingEligibility),
    sourceProof: Effect.serviceOption(CommerceSourceProfileOwnerProof),
  },
  { concurrency: 1 },
);

/**
 * Asks the owners everything a bulk Counterparty command foreseeably needs, before its transaction and the register's
 * lock. The answers are kept per exact item.
 */
export const prepareSourceCounterpartyAnswers = Effect.fn('SourceCounterpartyBulkItems.prepare')(function* prepare(
  scope: OperationalScope,
  items: readonly BulkItem[],
  requirements: SourceCounterpartyBulkRequirements,
) {
  const asked: AskedItems = {
    items: askedItems(scope, items),
    owners: yield* sourceOwners,
    requirements,
    scope,
  };
  const sourceSync = yield* sourceSyncProcessingSelected.pipe(Effect.mapError(callUnavailable));
  const prepared: ReadonlyMap<string, PreparedSourceCounterpartyAnswers> = new Map(
    sourceSync ? yield* sourceSyncAnswers(asked) : yield* standingAnswers(asked),
  );
  return prepared;
});

/** One item as the single command runs it: its payload, the id its rows carry and its own create services. */
export interface SourceCounterpartyBulkAttempt {
  readonly actionInvocationId: string;
  readonly payload: CreateCounterpartyPurchasingProfilePayload;
  readonly services: ProfilePersistenceServices['createCounterpartyPurchasingProfile'];
}
export type RunSourceCounterpartyBulkItems = <Failure, Requirements>(
  actionInvocationId: string,
  items: readonly BulkItem[],
  attempt: (
    item: SourceCounterpartyBulkAttempt,
  ) => Effect.Effect<CreateCounterpartyPurchasingProfileResult, Failure, Requirements>,
) => Effect.Effect<readonly BulkAnswer[], Failure | CreateCounterpartyPurchasingProfileRejected, Requirements>;

/** The call could not keep its items apart; nothing was written. */
const persistenceUnavailable = (cause: ProfilePersistenceDependencyFailure) =>
  Object.defineProperty(
    new CreateCounterpartyPurchasingProfileRejected({
      code: 'PERSISTENCE_UNAVAILABLE',
      reason: cause.reason,
      retryable: true,
    }),
    'cause',
    { configurable: true, value: cause },
  );

/** Runs the items of one call on the answers prepared for them, each as the single command runs it. */
export const sourceCounterpartyBulkItemsForTransaction = Effect.fn('SourceCounterpartyBulkItems.forTransaction')(
  function* forTransaction(
    transaction: Pick<ScopedTransactionExecutor, 'invoke'>,
    scope: OperationalScope,
    requirements: SourceCounterpartyBulkRequirements,
    prepared: ReadonlyMap<string, PreparedSourceCounterpartyAnswers>,
  ) {
    const { legalEntityId } = scope;
    if (legalEntityId === undefined) {
      return yield* new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'Customer Profile persistence requires a trusted Legal Entity scope',
      });
    }
    const savepoints = yield* SourceProfileItemSavepoints;
    const owners = yield* sourceOwners;
    const run: RunSourceCounterpartyBulkItems = (actionInvocationId, items, attempt) =>
      runSourceProfileItems(
        { actionInvocationId, items, savepoints, tenantId: scope.tenantId },
        { persistenceUnavailable, rejection: CreateCounterpartyPurchasingProfileRejected },
        (item, itemInvocation) =>
          attempt({
            actionInvocationId: itemInvocation,
            payload: item.payload,
            services: sourceCounterpartyItemCreateServices(
              transaction,
              { legalEntityId, scope },
              prepared.get(itemRevision(item)) ?? unprepared,
              owners,
              requirements,
            ),
          }),
      );
    return run;
  },
);
