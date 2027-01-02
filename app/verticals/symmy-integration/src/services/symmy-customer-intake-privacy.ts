import { SourceProcessingIdentitySchema } from '@app/privacy-contracts/domain/source-processing-source';
import { requireModuleOperation } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { OrganizationMembershipSourcePayloadSchema } from '@app/commerce-customer-context/domain/organization-membership-source';
import {
  OrganizationBusinessNameUpdateTemplateSchema,
  OrganizationBusinessUpdateInputSchema,
} from '@app/party-registry/apis/organization-record-facts';
import {
  SourceProcessingEligibilityRequestSchema,
  SymmyCustomerSourceIntakeConsumerModule,
  SymmyCustomerSourceIntakeOperation,
} from '@app/privacy-contracts/source-processing-eligibility';
import type {
  SourceProcessingEligibilityRequest,
  SourceProcessingEligibilityResponse,
} from '@app/privacy-contracts/source-processing-eligibility';
import { executeSourceProcessingEligibilityWithAuthorization } from '@app/privacy-contracts/source-processing-eligibility/client';
import { isSymmyIntakeSetItem, SYMMY_INTAKE_SET_MAX } from '@app/privacy-contracts/source-processing-eligibility-set';
import { executeSourceProcessingEligibilitySetWithAuthorization } from '@app/privacy-contracts/source-processing-eligibility-set/client';
import { executeAdmitSourceProcessingSubjectsWithAuthorization } from '@app/privacy/api/client';
import type { AdmitSourceProcessingSubjectsPayloadSchema } from '@app/privacy/api/admit-source-processing-subjects-action';
import {
  AdmitSourceProcessingSubjectsActionAlreadyCommittedProblemSchema,
  AdmitSourceProcessingSubjectsActionConflictProblemSchema,
  AdmitSourceProcessingSubjectsActionIneligibleProblemSchema,
  SOURCE_PROCESSING_SUBJECT_SET_MAX,
} from '@app/privacy/api/admit-source-processing-subjects-action';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { readVerifiedGatewayRouteScope } from '@app/core-runtime/auth/system-principal-context-provenance';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import {
  Array as EffectArray,
  Config,
  Context,
  Effect,
  Match,
  Option,
  Predicate,
  Redacted,
  Result,
  Schema,
} from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { SymmyPinnedEffect, SymmyPinnedJobPlan } from '../../shared/domain/symmy-job-execution.ts';
import {
  SymmyPartyCommerceIntentSchema,
  symmyMembershipCustomerSource,
} from '../../shared/domain/symmy-party-commerce-intents.ts';
import type { SymmyPartyCommerceIntent } from '../../shared/domain/symmy-party-commerce-intents.ts';
import {
  projectSymmyOrganizationAcceptedEffect,
  repeatsSymmyOrganizationName,
} from '../../shared/domain/symmy-source-organization-projections.ts';
import { SymmyJobStoreError } from '../persistence/symmy-job-store.ts';
import type { SymmyAdmissionRefusal } from '@app/shared-contracts/symmy';
import { symmyPartyCommerceIntentMatchesEffect } from './symmy-party-commerce-adapters.ts';
import { symmyIntegrationEvidenceCall } from '../declared-evidence-calls.ts';

type Target = NonNullable<SourceProcessingEligibilityRequest['target']>;

const profileTarget = (ref: {
  readonly resourceId: string;
  readonly resourceType: string;
}): NonNullable<AdmittedSubject['membershipProfile']> => ({
  kind:
    ref.resourceType === 'commerce.customer-context.retail-customer-profile'
      ? 'RETAIL_CUSTOMER_PROFILE'
      : 'COUNTERPARTY_PURCHASING_PROFILE',
  resourceId: ref.resourceId,
});

const partyTarget = (resourceId: string): Target => ({ kind: 'PARTY', resourceId });
const contactTarget = (resourceId: string): Target => ({ kind: 'PARTY_CONTACT_POINT', resourceId });
const target = (kind: Target['kind'], resourceId: string): Target => ({ kind, resourceId });

const processingTarget = (intent: SymmyPartyCommerceIntent): Target | null =>
  Match.value(intent).pipe(
    Match.tags({
      AddPartyContactPoint: ({ payload }) => partyTarget(payload.partyRef.resourceId),
      AddPartyContactPointFromParty: () => null,
      AddSavedAddress: ({ payload }) => profileTarget(payload.profile.profileRef),
      AddSavedCounterpartyAddressFromOwnerReceipts: () => null,
      AddSavedCounterpartyAddressFromProfileEffect: () => null,
      AddSavedRetailAddressFromOwnerReceipts: () => null,
      AddSavedRetailAddressFromProfileEffect: () => null,
      AssignCounterpartyPriceGroup: ({ payload }) =>
        target('COUNTERPARTY_PURCHASING_PROFILE', payload.profile.resourceId),
      AssignCounterpartyPriceGroupFromProfileEffect: () => null,
      AssignCustomerPriceGroup: ({ payload }) => target('RETAIL_CUSTOMER_PROFILE', payload.profile.resourceId),
      CreateCounterpartyProfile: ({ payload }) => target('COUNTERPARTY', payload.subject.counterpartyRef.resourceId),
      CreateCounterpartyProfileFromCounterparty: () => null,
      CustomerGroupCreate: () => null,
      CustomerGroupMembership: ({ payload }) => profileTarget(payload.profile.profileRef),
      CustomerGroupUpdate: () => null,
      CustomerProfileIco: ({ payload }) => profileTarget(payload.profileRef),
      EndPartyContactPoint: ({ payload }) => contactTarget(payload.contactPointRef.resourceId),
      EnsureRetailProfile: ({ payload }) => partyTarget(payload.subject.partyRef.resourceId),
      EnsureRetailProfileFromParty: () => null,
      ImportBuyerVatStatus: ({ payload }) => target('COUNTERPARTY', payload.counterpartyRef),
      ImportBuyerVatStatusFromCounterparty: () => null,
      OnboardCounterpartyCustomer: ({ payload }) => partyTarget(payload.partyRef.resourceId),
      OnboardCounterpartyCustomerFromParty: () => null,
      OrganizationCustomerProfileIco: ({ payload }) => profileTarget(payload.profileRef),
      OrganizationCustomerProfileIcoFromProfileEffect: () => null,
      PartyCorrect: ({ payload }) =>
        Match.value(payload).pipe(
          Match.when({ factKind: 'RELATIONSHIP' }, () => null),
          Match.orElse((command) => partyTarget(command.partyId)),
        ),
      PartyCreate: () => null,
      PartyMatch: ({ payload }) =>
        payload.priorCaseRef === undefined ? null : target('DUPLICATE_CANDIDATE', payload.priorCaseRef.resourceId),
      PartyUpdate: ({ payload }) => partyTarget(payload.partyRef.resourceId),
      RemoveSavedAddress: ({ payload }) => profileTarget(payload.profile.profileRef),
      UpdateOrganizationNameFromParty: () => null,
      UpdatePartyContactPoint: ({ payload }) => contactTarget(payload.contactPointRef.resourceId),
      UpdateSavedAddress: ({ payload }) => profileTarget(payload.profile.profileRef),
    }),
    Match.exhaustive,
  );

const sourcePersonReference = (intent: SymmyPartyCommerceIntent) =>
  Match.value(intent).pipe(
    Match.tags({
      CreateCounterpartyProfile: ({ payload }) => payload.partySourceReference,
      EnsureRetailProfile: ({ payload }) => payload.partySourceReference,
    }),
    Match.orElse(() => null),
  );

type Source = NonNullable<SourceProcessingEligibilityRequest['source']>;
const sourceEquivalent = Schema.toEquivalence(SourceProcessingIdentitySchema);
const flattenSourceReference = (
  reference: Extract<SymmyPartyCommerceIntent, { _tag: 'AddPartyContactPointFromParty' }>['payload']['sourceReference'],
): Source | null =>
  reference === undefined
    ? null
    : { ...reference.source, occurrenceId: reference.occurrenceId, recordId: reference.recordId };

const flattenProfileSource = (
  source: Extract<SymmyPartyCommerceIntent, { _tag: 'EnsureRetailProfileFromParty' }>['payload']['source'],
): Source | null =>
  source === undefined
    ? null
    : {
        issuer: source.issuer,
        namespace: source.namespace,
        occurrenceId: source.occurrenceId,
        recordId: source.recordId,
        recordType: source.recordType,
        routeRef: source.route.id,
      };

const deferredSource = (intent: SymmyPartyCommerceIntent, occurrenceId: string): Source | null | 'DIRECT' =>
  Match.value(intent).pipe(
    Match.tags({
      AddPartyContactPointFromParty: ({ payload }) => flattenSourceReference(payload.sourceReference),
      AddSavedCounterpartyAddressFromOwnerReceipts: ({ payload }) => payload.source?.identity ?? null,
      AddSavedCounterpartyAddressFromProfileEffect: ({ payload }) => payload.source?.identity ?? null,
      AddSavedRetailAddressFromOwnerReceipts: ({ payload }) => payload.source?.identity ?? null,
      AddSavedRetailAddressFromProfileEffect: ({ payload }) => payload.source?.identity ?? null,
      AssignCounterpartyPriceGroupFromProfileEffect: ({ payload }) => flattenProfileSource(payload.source),
      CreateCounterpartyProfileFromCounterparty: ({ payload }) => flattenProfileSource(payload.source),
      EnsureRetailProfileFromParty: ({ payload }) => flattenProfileSource(payload.source),
      ImportBuyerVatStatusFromCounterparty: ({ payload }) => ({
        issuer: payload.issuerId,
        namespace: payload.sourceNamespace,
        occurrenceId,
        recordId: payload.sourceRecordId,
        recordType: 'CUSTOMER',
        routeRef: payload.routeId,
      }),
      OnboardCounterpartyCustomerFromParty: ({ payload }) => flattenSourceReference(payload.sourceReference),
      OrganizationCustomerProfileIcoFromProfileEffect: ({ sourceReference }) => flattenSourceReference(sourceReference),
    }),
    Match.orElse(() => 'DIRECT' as const),
  );

const unavailable = (cause?: unknown) => {
  const error = new SymmyJobStoreError({ code: 'unavailable' });
  return cause === undefined ? error : Object.defineProperty(error, 'cause', { value: Redacted.make(cause) });
};
const denied = (refusal: SymmyAdmissionRefusal) => new SymmyJobStoreError({ code: 'route_denied', refusal });

const rejectExtraFields = { onExcessProperty: 'error' } as const;
const organizationBusinessUse = (
  intent: SymmyPartyCommerceIntent,
): NonNullable<SourceProcessingEligibilityRequest['organizationBusinessUse']> | null => {
  if (Option.isNone(Schema.decodeUnknownOption(SymmyPartyCommerceIntentSchema, rejectExtraFields)(intent))) {
    return null;
  }
  return Match.value(intent).pipe(
    Match.tags({
      AssignCounterpartyPriceGroup: ({ payload }) =>
        payload.processingKind === 'ORGANIZATION_BUSINESS' ? ('PRICE_GROUP_ASSIGNMENT' as const) : null,
      CustomerGroupMembership: ({ payload }) =>
        Option.isSome(Schema.decodeUnknownOption(OrganizationMembershipSourcePayloadSchema, rejectExtraFields)(payload))
          ? ('GROUP_MEMBERSHIP' as const)
          : null,
      OrganizationCustomerProfileIco: () => 'COMPANY_ICO' as const,
      PartyUpdate: ({ payload }) =>
        Option.isSome(Schema.decodeUnknownOption(OrganizationBusinessUpdateInputSchema, rejectExtraFields)(payload))
          ? ('COMPANY_NAME' as const)
          : null,
    }),
    Match.orElse(() => null),
  );
};

const isPendingName = Schema.is(Schema.Struct({ _tag: OrganizationBusinessNameUpdateTemplateSchema.fields._tag }));

const customerIntakeRequest = Effect.fn('SymmyCustomerIntakePrivacy.request')(function* projectRequest(
  plan: SymmyPinnedJobPlan,
  effect: SymmyPinnedEffect,
  scope: OperationalScope,
) {
  if (!Schema.is(SymmyPartyCommerceIntentSchema)(effect.intent)) {
    if (isPendingName(effect.intent)) {
      return yield* denied('intake_plan_not_classifiable');
    }
    return Option.none<SourceProcessingEligibilityRequest>();
  }
  if (Option.isSome(yield* projectSymmyOrganizationAcceptedEffect(plan, effect))) {
    if (isPendingName(effect.intent) && !(yield* repeatsSymmyOrganizationName(plan, effect))) {
      return yield* denied('intake_plan_not_classifiable');
    }
    return Option.none<SourceProcessingEligibilityRequest>();
  }
  // A pending company name has no native target yet. Only its exact accepted organization DAG classifies it;
  // malformed or unbound templates cannot fall through to personal intake or a null-target COMPANY_NAME request.
  if (isPendingName(effect.intent)) {
    return yield* denied('intake_plan_not_classifiable');
  }
  if (scope.legalEntityId === undefined) {
    return yield* unavailable();
  }
  const { occurrenceId, record } = effect.ref.occurrence;
  const source = {
    issuer: record.issuerId,
    namespace: record.sourceNamespace,
    occurrenceId,
    recordId: record.sourceRecordId,
    recordType: record.entityKind,
    routeRef: record.route.integrationRouteId,
  };
  const deferred = deferredSource(effect.intent, occurrenceId);
  const matches =
    deferred === 'DIRECT'
      ? symmyPartyCommerceIntentMatchesEffect({ effect, legalEntityId: scope.legalEntityId }, effect.intent)
      : deferred !== null && sourceEquivalent(source, deferred);
  if (!matches) {
    return yield* denied('intake_plan_not_classifiable');
  }
  if (
    record.entityKind === 'CUSTOMER_GROUP' &&
    Match.value(effect.intent).pipe(
      Match.tag('CustomerGroupCreate', 'CustomerGroupUpdate', () => true),
      Match.orElse(() => false),
    )
  ) {
    return Option.none<SourceProcessingEligibilityRequest>();
  }
  const reference = sourcePersonReference(effect.intent);
  const request = {
    consumerModuleId: SymmyCustomerSourceIntakeConsumerModule,
    operation: SymmyCustomerSourceIntakeOperation,
    source,
    target: processingTarget(effect.intent),
  };
  if (reference !== null && reference !== undefined) {
    Object.assign(request, { partySourceReference: reference });
  }
  const businessUse = organizationBusinessUse(effect.intent);
  if (businessUse !== null) {
    Object.assign(request, { organizationBusinessUse: businessUse });
  }
  return yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)(request).pipe(
    Effect.mapError(unavailable),
    Effect.map(Option.some),
  );
});

const requestEquivalent = Schema.toEquivalence(SourceProcessingEligibilityRequestSchema);
const customerIntakePrivacyRequirement = 'integration.symmy.requirement.customer-intake-privacy';
const customerIntakePrivacySetRequirement = 'integration.symmy.requirement.customer-intake-privacy-set';
/**
 * Bounded concurrency for the independent Privacy eligibility Reads of one intake. Subjects and child records are
 * admitted as one set instead: every admission holds the route's authorization row and the tenant write lock.
 */
const PRIVACY_CHECK_CONCURRENCY = 8;
const customerIntakeAdmissionRequirement = 'integration.symmy.requirement.customer-intake-subject-admission';

type Item = SymmyPinnedJobPlan['items'][number];
type AdmitSubjectsPayload = typeof AdmitSourceProcessingSubjectsPayloadSchema.Type;
type AdmittedSubject = AdmitSubjectsPayload['items'][number];
type AdmittedSource = AdmittedSubject['source'];
const admissionAlreadyCommitted = Schema.is(AdmitSourceProcessingSubjectsActionAlreadyCommittedProblemSchema);
const admissionRefused = Schema.is(
  Schema.Union([
    AdmitSourceProcessingSubjectsActionConflictProblemSchema,
    AdmitSourceProcessingSubjectsActionIneligibleProblemSchema,
  ]),
);

/** The source occurrence an item's effects share. An item without an effect pins none: it names no source record. */
const itemOccurrence = (item: Item) => item.effects[0]?.ref.occurrence;
type ItemOccurrence = NonNullable<ReturnType<typeof itemOccurrence>>;
const itemSource = ({ record }: ItemOccurrence): AdmittedSource => ({
  issuer: record.issuerId,
  namespace: record.sourceNamespace,
  recordId: record.sourceRecordId,
  recordType: record.entityKind,
  routeRef: record.route.integrationRouteId,
});

const itemsByKey = (plan: SymmyPinnedJobPlan) => new Map<string, Item>(plan.items.map((item) => [item.itemKey, item]));

/**
 * The customer record an item describes: the item of the one dependency-free effect (the customer's Party create)
 * that every effect of the item reaches through its dependencies. The walk follows effects, not items: an
 * organization's customer item and its name item depend on each other's effects, which is no cycle. Array order
 * never chooses which person an item describes; a cycle, a missing prerequisite or two roots refuse the plan.
 */
const rootItemOf = Effect.fn('SymmyCustomerIntakePrivacy.rootItem')(function* rootItem(
  byKey: ReadonlyMap<string, Item>,
  item: Item,
): Effect.fn.Return<Item, SymmyJobStoreError> {
  const roots = new Set<string>();
  const visit = (
    effect: Item['effects'][number],
    itemKey: string,
    path: ReadonlySet<string>,
  ): Effect.Effect<void, SymmyJobStoreError> => {
    const dependencies = effect.dependsOn ?? [];
    if (dependencies.length === 0) {
      roots.add(itemKey);
      return Effect.void;
    }
    return Effect.forEach(
      dependencies,
      (dependency) => {
        const parentItemKey = Predicate.isString(dependency) ? itemKey : dependency.itemKey;
        const parentEffectKey = Predicate.isString(dependency) ? dependency : dependency.effectKey;
        const step = `${parentItemKey}\u0000${parentEffectKey}`;
        const parents = byKey.get(parentItemKey)?.effects.filter(({ effectKey }) => effectKey === parentEffectKey);
        const [parent] = parents ?? [];
        return path.has(step) || parents?.length !== 1 || parent === undefined
          ? Effect.fail(denied('intake_plan_not_classifiable'))
          : visit(parent, parentItemKey, new Set([...path, step]));
      },
      { concurrency: 1, discard: true },
    );
  };
  yield* Effect.forEach(
    item.effects,
    (effect) => visit(effect, item.itemKey, new Set([`${item.itemKey}\u0000${effect.effectKey}`])),
    { concurrency: 1, discard: true },
  );
  const [rootKey] = roots;
  const root = rootKey === undefined ? undefined : byKey.get(rootKey);
  if (roots.size !== 1 || root === undefined) {
    return yield* denied('intake_plan_not_classifiable');
  }
  return root;
});

const sameSource = (left: AdmittedSource, right: AdmittedSource) =>
  computeCanonicalValueHash(left) === computeCanonicalValueHash(right);

/**
 * One admission per customer record: its own source and the child records (contacts, addresses) built on it. Two
 * customers never share a subject; a child always belongs to the root record it depends on. A customer a request names
 * twice is one record with the child records of both rows. A membership stays its own admission: its record names one
 * profile, so a repeated one is refused by Privacy and never folded into another.
 */
export const projectSymmyCustomerIntakeAdmissions = Effect.fn('SymmyCustomerIntakePrivacy.admissions')(
  function* admissions(plan: SymmyPinnedJobPlan, personalItemKeys: ReadonlySet<string>) {
    const byKey = itemsByKey(plan);
    const groups = new Map<
      string,
      { readonly children: Map<string, AdmittedSource>; readonly occurrence: ItemOccurrence; readonly root: Item }
    >();
    yield* Effect.forEach(
      plan.items.filter(({ effects, itemKey }) => effects.length > 0 && personalItemKeys.has(itemKey)),
      Effect.fnUntraced(function* groupItem(item) {
        const root = yield* rootItemOf(byKey, item);
        const occurrence = itemOccurrence(item);
        const rootOccurrence = itemOccurrence(root);
        if (occurrence === undefined || rootOccurrence === undefined) {
          return yield* denied('intake_plan_not_classifiable');
        }
        const rootSource = itemSource(rootOccurrence);
        const groupKey =
          rootSource.recordType === 'CUSTOMER_GROUP_MEMBERSHIP' ? root.itemKey : computeCanonicalValueHash(rootSource);
        const group = groups.get(groupKey) ?? {
          children: new Map<string, AdmittedSource>(),
          occurrence: rootOccurrence,
          root,
        };
        groups.set(groupKey, group);
        const source = itemSource(occurrence);
        if (!sameSource(source, rootSource)) {
          group.children.set(computeCanonicalValueHash(source), source);
        }
        return yield* Effect.void;
      }),
      { concurrency: 1, discard: true },
    );
    return [...groups.values()].map(({ children, occurrence, root }) => {
      const source = itemSource(occurrence);
      const memberships = root.effects.flatMap(({ intent }) =>
        Schema.is(SymmyPartyCommerceIntentSchema)(intent)
          ? Match.value(intent).pipe(
              Match.tag('CustomerGroupMembership', ({ payload: membership }) => {
                const customerSource = symmyMembershipCustomerSource(membership);
                const membershipProfile = profileTarget(membership.profile.profileRef);
                // An ERP membership also names the exact customer record the owner resolved it from.
                return [
                  customerSource === undefined
                    ? { membershipProfile }
                    : {
                        membershipCustomer: {
                          issuer: customerSource.issuer,
                          namespace: customerSource.namespace,
                          recordId: customerSource.recordId,
                          recordType: customerSource.recordType,
                          routeRef: customerSource.route.id,
                        },
                        membershipProfile,
                      },
                ];
              }),
              Match.orElse(() => []),
            )
          : [],
      );
      const payload: AdmittedSubject = { childSources: [...children.values()], source };
      if (source.recordType === 'CUSTOMER_GROUP_MEMBERSHIP' && memberships[0] !== undefined) {
        Object.assign(payload, memberships[0]);
      }

      return { occurrenceId: occurrence.occurrenceId, payload };
    });
  },
);

type Admission = Effect.Success<ReturnType<typeof projectSymmyCustomerIntakeAdmissions>>[number];

/** One governed Privacy admission of several subjects, answered with the commitments of each in request order. */
const admitSubjects = Effect.fn('SymmyCustomerIntakePrivacy.admitSubjects')(function* admitSubjects(
  scope: OperationalScope,
  payload: AdmitSubjectsPayload,
  idempotencyKey: string,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const requestCorrelation = yield* crypto.uuidV4();
  const gateway = yield* acquireDelegatedGatewayContext(
    {
      audience: 'privacy',
      callingAppId: 'symmy-integration',
      legalEntityScope: 'subject',
      requestCorrelation,
      subject: { _tag: 'Assertion', scope },
    },
    crypto,
  ).pipe(Effect.mapError(unavailable));
  return yield* executeAdmitSourceProcessingSubjectsWithAuthorization(
    payload,
    gateway.authorization,
    requestCorrelation,
    {
      baseUrl: gateway.apiBaseUrl,
      compositionRevision: gateway.compositionRevision,
      idempotencyKey,
    },
  ).pipe(
    Effect.flatMap((receipt) =>
      'items' in receipt
        ? Effect.succeed(receipt.items.map(({ bindingCommitments }) => bindingCommitments))
        : Effect.fail(unavailable()),
    ),
    // Subjects without a child record bind nothing, so their committed admission answers like the first one did.
    Effect.catchIf(admissionAlreadyCommitted, () =>
      payload.preparation === undefined
        ? Effect.succeed(payload.items.map((): readonly string[] => []))
        : Effect.fail(unavailable()),
    ),
    // The caller gets only the route denial; the service log names which Privacy gate refused, never the payload.
    Effect.tapError((cause) =>
      admissionRefused(cause)
        ? Effect.logWarning({
            boundary: 'symmy-customer-intake',
            refusal: 'privacy_subject_admission',
            status: cause.status,
          })
        : Effect.void,
    ),
    Effect.mapError((cause) => (admissionRefused(cause) ? denied('privacy_subject_refused') : unavailable(cause))),
  );
});

/** The two governed Privacy calls of one intake: the subject admission Action and the eligibility Read. */
export interface SymmyCustomerIntakePrivacyCalls {
  /** Admits every item or none; the answer holds the binding commitments of each item, in request order. */
  readonly admit: (
    payload: AdmitSubjectsPayload,
    idempotencyKey: string,
  ) => Effect.Effect<readonly (readonly string[])[], SymmyJobStoreError>;
  readonly check: (request: SourceProcessingEligibilityRequest) => Effect.Effect<void, SymmyJobStoreError>;
}

type Preparation = NonNullable<AdmitSubjectsPayload['preparation']>;
const childSourcesOf = ({ payload }: Admission) =>
  payload.membershipProfile === undefined ? payload.childSources : [payload.source];
const hasChildren = ({ payload }: Admission) =>
  payload.membershipProfile !== undefined || payload.childSources.length > 0;

/** The subjects one plan admits, in the sets Privacy takes; one set for every unit OntOS cuts a request into. */
const admitSets = Effect.fn('SymmyCustomerIntakePrivacy.admitSets')(function* admitSets(
  subjects: readonly { readonly commitments: number; readonly payload: AdmittedSubject }[],
  admit: (items: readonly AdmittedSubject[], set: number) => ReturnType<SymmyCustomerIntakePrivacyCalls['admit']>,
) {
  const answers = yield* Effect.forEach(
    EffectArray.chunksOf(subjects, SOURCE_PROCESSING_SUBJECT_SET_MAX),
    (set, index) =>
      admit(
        set.map(({ payload }) => payload),
        index,
      ).pipe(
        Effect.filterOrFail(
          (answered) =>
            answered.length === set.length &&
            set.every(({ commitments }, position) => answered[position]?.length === commitments),
          () => unavailable(),
        ),
      ),
    { concurrency: 1 },
  );
  return answers.flat().flat();
});

/**
 * The order that keeps a refused plan from leaving a binding behind:
 * 1. first contact creates or finds the Privacy subject of every customer record itself, in one call, and binds no
 *    other record to any of them;
 * 2. Privacy checks every use of the plan, with the bindings of the plan only proposed;
 * 3. Privacy returns, again in one call, a preparation receipt for each group. It writes only nonexclusive candidates.
 *    Only the native job transaction may consume those exact receipts, by opening its Core fence and committing the
 *    selection in its native result.
 */
export const settleSymmyCustomerIntake = Effect.fn('SymmyCustomerIntakePrivacy.settle')(function* settle(
  intake: {
    readonly admissions: readonly Admission[];
    readonly requests: readonly SourceProcessingEligibilityRequest[];
  },
  privacy: SymmyCustomerIntakePrivacyCalls,
  preparation: Preparation,
) {
  const customers = intake.admissions.filter(({ payload }) => payload.membershipProfile === undefined);
  // The same customers of the same request are the same admission: a repeat after a lost answer writes nothing again.
  const customersKey = computeCanonicalValueHash(
    customers.map(({ occurrenceId, payload: { source } }) => ({ occurrenceId, source })),
  );
  yield* admitSets(
    customers.map(({ payload: { source } }) => ({ commitments: 0, payload: { childSources: [], source } })),
    (items, set) => privacy.admit({ items }, `privacy-source-admission:${customersKey}:subjects:${set}`),
  );
  const groups = intake.admissions.filter(hasChildren);
  // Only a group admission commits a child binding before the admission transaction. A plan with no group commits
  // nothing in preparation, so the admission's own in-transaction recheck of every use is its single eligibility
  // Read: running the same checks here only doubled the Privacy round trips of a customer import.
  if (groups.length > 0) {
    yield* Effect.forEach(intake.requests, privacy.check, {
      concurrency: PRIVACY_CHECK_CONCURRENCY,
      discard: true,
    });
  }
  const commitments = yield* admitSets(
    groups.map((group) => ({ commitments: childSourcesOf(group).length, payload: group.payload })),
    (items, set) =>
      privacy.admit({ items, preparation }, `privacy-source-admission:${preparation.preparationId}:children:${set}`),
  );
  return new Set(commitments).size === commitments.length ? commitments : yield* unavailable();
});

const itemRequests = Effect.fn('SymmyCustomerIntakePrivacy.itemRequests')(function* itemRequests(
  scope: OperationalScope,
  plan: SymmyPinnedJobPlan,
) {
  return yield* Effect.forEach(
    plan.items,
    (item) =>
      Effect.forEach(item.effects, (effect) => customerIntakeRequest(plan, effect, scope), { concurrency: 1 }).pipe(
        Effect.map((candidates) => ({ item, requests: EffectArray.getSomes(candidates) })),
      ),
    { concurrency: 1 },
  );
});

/** A canonical organization business intent keeps its exact Privacy context; only personal uses fall under the route. */
const isPersonalUse = (request: SourceProcessingEligibilityRequest) => request.organizationBusinessUse === undefined;

/**
 * In source-sync mode (every AKROS environment) Privacy's source-sync policy is the authority for Symmy's data: it
 * answers the intake of a group membership record itself, for a person as for an organisation. A membership then binds
 * no child to the member's Privacy subject, so its item is never admitted; outside that mode it is.
 */
const sourceSyncEnabled = Config.Boolean('ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED').pipe(
  Config.withDefault(false),
  Effect.mapError(unavailable),
);
const membershipAdmitted = sourceSyncEnabled.pipe(Effect.map((sourceSync) => !sourceSync));
const isMembershipItem = (item: Item) => itemOccurrence(item)?.record.entityKind === 'CUSTOMER_GROUP_MEMBERSHIP';

/**
 * The uses and admissions of one plan. A personal use of a contact or an address names the customer record it
 * describes, so Privacy evaluates it for that customer before the binding of the record is committed.
 */
export const projectSymmyCustomerIntake = Effect.fn('SymmyCustomerIntakePrivacy.project')(function* project(
  scope: OperationalScope,
  plan: SymmyPinnedJobPlan,
) {
  const items = yield* itemRequests(scope, plan);
  const admitMemberships = yield* membershipAdmitted;
  const byKey = itemsByKey(plan);
  const describedUses = yield* Effect.forEach(
    items,
    Effect.fnUntraced(function* describeItem({ item, requests: uses }) {
      if (!uses.some(isPersonalUse)) {
        return uses;
      }
      const root = yield* rootItemOf(byKey, item);
      const occurrence = itemOccurrence(item);
      const customerOccurrence = itemOccurrence(root);
      // An effect-free refusal pins no source and asks for no use.
      if (occurrence === undefined || customerOccurrence === undefined) {
        return uses;
      }
      const source = itemSource(occurrence);
      const customer = itemSource(customerOccurrence);
      return uses.map((request) =>
        isPersonalUse(request) && !sameSource(source, customer)
          ? { ...request, describedSubjectSource: customer }
          : request,
      );
    }),
    { concurrency: 1 },
  );
  const requests = yield* Effect.forEach(
    describedUses.flat(),
    (request) =>
      Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)(request).pipe(Effect.mapError(unavailable)),
    { concurrency: 1 },
  );
  return {
    admissions: yield* projectSymmyCustomerIntakeAdmissions(
      plan,
      new Set(
        items.flatMap(({ item, requests: uses }) =>
          uses.some(isPersonalUse) && (admitMemberships || !isMembershipItem(item)) ? [item.itemKey] : [],
        ),
      ),
    ),
    requests: EffectArray.dedupeWith(requests, requestEquivalent),
  };
});

/** The eligible source, the customer record it describes and the owner target are the only facts handed to Privacy. */
export const projectSymmyCustomerIntakeRequests = (scope: OperationalScope, plan: SymmyPinnedJobPlan) =>
  projectSymmyCustomerIntake(scope, plan).pipe(Effect.map(({ requests }) => requests));

/**
 * Admits each customer under the route's standing authorization and checks every exact use before C14 writes any new
 * personal input. Native owners still recheck at dispatch.
 */
/**
 * The uses one Privacy Read of the recheck answers, in order. One use is asked with the single Read, more than one
 * with one current decision set.
 */
export type SymmyIntakeUses = EffectArray.NonEmptyReadonlyArray<SourceProcessingEligibilityRequest>;
/** One Read of the job transaction, with the gateway context Shell sealed to exactly its request body. */
export interface SymmyAuthorizedIntakeCheck {
  readonly gateway: {
    readonly apiBaseUrl: string;
    readonly authorization: Redacted.Redacted;
    readonly compositionRevision: string;
    readonly requestCorrelation: string;
  };
  readonly uses: SymmyIntakeUses;
}
/** A preparation belongs to this exact Core invocation; it never supplies a reusable Privacy allowance. */
export interface SymmyCustomerIntakePreparation {
  readonly actionInvocationId: string;
  readonly authorizedChecks: readonly SymmyAuthorizedIntakeCheck[];
  readonly bindingCommitments: readonly string[];
  readonly intakeHash: string;
  readonly preparationId: string;
  readonly scope: OperationalScope;
}
export const customerIntakePreparationMatches = (
  prepared: SymmyCustomerIntakePreparation,
  current: {
    readonly actionInvocationId: string;
    readonly intake: Effect.Success<ReturnType<typeof projectSymmyCustomerIntake>>;
    readonly scope: OperationalScope;
  },
) =>
  prepared.actionInvocationId === current.actionInvocationId &&
  prepared.scope.tenantId === current.scope.tenantId &&
  prepared.scope.principalId === current.scope.principalId &&
  prepared.scope.authMethod === current.scope.authMethod &&
  prepared.scope.authContextRef === current.scope.authContextRef &&
  prepared.scope.legalEntityId === current.scope.legalEntityId &&
  prepared.intakeHash === computeCanonicalValueHash(current.intake);

export class SymmyPreparedCustomerIntake extends Context.Service<
  SymmyPreparedCustomerIntake,
  {
    readonly verify: (input: {
      readonly actionInvocationId: string;
      readonly intake: Effect.Success<ReturnType<typeof projectSymmyCustomerIntake>>;
      readonly scope: OperationalScope;
    }) => Effect.Effect<
      Pick<SymmyCustomerIntakePreparation, 'authorizedChecks' | 'bindingCommitments' | 'preparationId'>,
      SymmyJobStoreError
    >;
  }
>()('@app/symmy-integration/services/symmy-customer-intake-privacy/SymmyPreparedCustomerIntake') {}

const requireIntakeReadScope = Effect.fn('SymmyCustomerIntakePrivacy.requireReadScope')(function* requireReadScope(
  scope: OperationalScope,
  requirementKeys: readonly string[],
) {
  if (scope.authMethod !== 'api_key' || scope.legalEntityId === undefined) {
    return yield* unavailable();
  }
  return yield* Effect.forEach(
    requirementKeys,
    (key) => requireModuleOperation(key).pipe(Effect.mapError(unavailable)),
    { concurrency: 1, discard: true },
  );
});

const isSet = (uses: SymmyIntakeUses) => uses.length > 1;
const readRequirement = (uses: SymmyIntakeUses) =>
  isSet(uses) ? customerIntakePrivacySetRequirement : customerIntakePrivacyRequirement;
const readRequirements = (reads: readonly SymmyIntakeUses[]) => EffectArray.dedupe(reads.map(readRequirement));

/**
 * The source route whose uses may join a set: that of the customers route Shell signed for this exact caller, without
 * a group selector. A customer group route, a selected route and a scope without a signed route have none.
 */
const setSourceRoute = (scope: OperationalScope) => {
  const route = readVerifiedGatewayRouteScope(scope);
  return route !== undefined &&
    route.routeKey === 'customersBatch' &&
    route.routeCode === undefined &&
    route.nativeReadReceiver === undefined &&
    route.tenantId === scope.tenantId &&
    route.principalId === scope.principalId &&
    route.legalEntityId !== undefined &&
    route.legalEntityId === scope.legalEntityId
    ? Option.some(route.sourceRouteId)
    : Option.none();
};

/**
 * The Reads that recheck these uses. Under source sync, the uses a Privacy set admits are cut in order into sets, only
 * on the signed customers route and only for records of its source route; every other use, and one left over, stays a
 * single Read. The protocol is chosen before anything is authorized.
 */
export const planSymmyIntakeReads = Effect.fn('SymmyCustomerIntakePrivacy.planReads')(function* planReads(
  scope: OperationalScope,
  requests: readonly SourceProcessingEligibilityRequest[],
) {
  const sourceSync = yield* sourceSyncEnabled;
  const setRoute = sourceSync ? setSourceRoute(scope) : Option.none();
  const joinsSet = (request: SourceProcessingEligibilityRequest) =>
    Option.exists(setRoute, (sourceRouteId) => request.source?.routeRef === sourceRouteId) &&
    isSymmyIntakeSetItem(request);
  const [joined, singles] = EffectArray.partition(requests, (request) =>
    joinsSet(request) ? Result.succeed(request) : Result.fail(request),
  );
  const reads: readonly SymmyIntakeUses[] = [
    ...EffectArray.chunksOf(joined, SYMMY_INTAKE_SET_MAX),
    ...singles.map((request) => EffectArray.of(request)),
  ];
  return reads;
});

/** Seals one gateway context to one exact Read. Shell reads the current route for it, so no transaction waits here. */
const authorizeIntakeCheck = Effect.fn('SymmyCustomerIntakePrivacy.authorizeCheck')(function* authorizeCheck(
  scope: OperationalScope,
  crypto: SecureRandom.SecureRandom['Service'],
  uses: SymmyIntakeUses,
) {
  const requestCorrelation = yield* crypto.uuidV4();
  const { apiBaseUrl, authorization, compositionRevision } = yield* acquireDelegatedGatewayContext(
    {
      audience: 'privacy',
      callingAppId: 'symmy-integration',
      legalEntityScope: 'subject',
      requestCorrelation,
      subject: {
        _tag: 'NativeRouteRead',
        operationRequirementKey: readRequirement(uses),
        requestHash: computeCanonicalValueHash(isSet(uses) ? { requests: uses } : uses[0]),
        scope,
      },
    },
    crypto,
  ).pipe(Effect.mapError(unavailable));
  const check: SymmyAuthorizedIntakeCheck = {
    gateway: { apiBaseUrl, authorization: Redacted.make(authorization), compositionRevision, requestCorrelation },
    uses,
  };
  return check;
});

type Decisions = readonly SourceProcessingEligibilityResponse[];
/** A set answers by position. Source-sync evidence also names its use, so a decision of another use is no answer. */
const answersUse = (decision: SourceProcessingEligibilityResponse, request: SourceProcessingEligibilityRequest) =>
  decision.outcome === 'DENIED' ||
  !Predicate.isTagged(decision.evidence, 'SOURCE_SYNC_PROCESSING_POLICY') ||
  (decision.evidence.operation === request.operation &&
    decision.evidence.consumerModuleId === request.consumerModuleId &&
    computeCanonicalValueHash(decision.evidence.source) === computeCanonicalValueHash(request.source) &&
    computeCanonicalValueHash(decision.evidence.target) === computeCanonicalValueHash(request.target));

/** Sends one sealed Read. A set that does not answer each of its uses answers none of them. */
const exchangeIntakeRead = ({ gateway, uses }: SymmyAuthorizedIntakeCheck) => {
  const { apiBaseUrl, compositionRevision, requestCorrelation } = gateway;
  const authorization = Redacted.value(gateway.authorization);
  const options = { baseUrl: apiBaseUrl, compositionRevision };
  return isSet(uses)
    ? executeSourceProcessingEligibilitySetWithAuthorization(
        { requests: uses },
        authorization,
        requestCorrelation,
        options,
      ).pipe(
        Effect.map(({ decisions }): Decisions => decisions),
        Effect.mapError(unavailable),
        Effect.filterOrFail(
          (decisions) =>
            decisions.length === uses.length &&
            EffectArray.zip(decisions, uses).every(([decision, use]) => answersUse(decision, use)),
          () => unavailable(),
        ),
      )
    : executeSourceProcessingEligibilityWithAuthorization(uses[0], authorization, requestCorrelation, options).pipe(
        Effect.map((decision): Decisions => [decision]),
        Effect.mapError(unavailable),
      );
};

/** Asks Privacy for its current decision on every use of one Read; the first denial in use order refuses it. */
const readIntakeCheck = Effect.fn('SymmyCustomerIntakePrivacy.readCheck')(function* readCheck(
  check: SymmyAuthorizedIntakeCheck,
) {
  // Declared in-transaction evidence call (demo divergence, DEPLOYMENT.md); see ../declared-evidence-calls.ts.
  const decisions = yield* exchangeIntakeRead(check).pipe(symmyIntegrationEvidenceCall.customerIntakePrivacy);
  const refusal = decisions.find((decision) => decision.outcome === 'DENIED');
  if (refusal !== undefined) {
    yield* Effect.logWarning({
      boundary: 'symmy-customer-intake',
      reason: refusal.reason,
      refusal: 'privacy_source_use',
    });
    return yield* refusal.reason === 'AUTHORITY_NOT_CURRENT'
      ? new SymmyJobStoreError({ code: 'unavailable', refusal: 'privacy_authority_not_current' })
      : denied('privacy_use_refused');
  }
  return yield* Effect.void;
});

/**
 * The uses the job transaction rechecks. Privacy returned the commitments in requested CHILD order; the use of a child
 * names the commitment of its precise source, and every commitment is named by a use of the plan.
 */
export const symmyCustomerIntakeRechecks = Effect.fn('SymmyCustomerIntakePrivacy.rechecks')(function* rechecks(
  intake: Effect.Success<ReturnType<typeof projectSymmyCustomerIntake>>,
  bindingCommitments: readonly string[],
  preparation: Preparation,
) {
  const admitMemberships = yield* membershipAdmitted;
  const childSources = intake.admissions.flatMap(childSourcesOf);
  const bySource = new Map(
    childSources.map((source, index) => [computeCanonicalValueHash(source), bindingCommitments[index]]),
  );
  if (bySource.size !== childSources.length || childSources.length !== bindingCommitments.length) {
    return yield* denied('intake_plan_not_classifiable');
  }
  const named = new Set<string>();
  const requests = yield* Effect.forEach(
    intake.requests,
    Effect.fnUntraced(function* recheck(request) {
      if (
        !isPersonalUse(request) ||
        (request.describedSubjectSource === undefined &&
          (request.source?.recordType !== 'CUSTOMER_GROUP_MEMBERSHIP' || !admitMemberships))
      ) {
        return request;
      }
      if (request.source === null) {
        return yield* denied('intake_plan_not_classifiable');
      }
      const { occurrenceId: _occurrenceId, ...source } = request.source;
      const bindingCommitment = bySource.get(computeCanonicalValueHash(source));
      if (bindingCommitment === undefined) {
        return yield* denied('intake_plan_not_classifiable');
      }
      named.add(bindingCommitment);
      return { ...request, preparation: { bindingCommitment, ...preparation } };
    }),
    { concurrency: 1 },
  );
  return named.size === childSources.length ? requests : yield* denied('intake_plan_not_classifiable');
});

/**
 * Runs only in Core's post-permission, pre-transaction permit phase: nested Privacy Actions must not wait on the
 * Symmy write's tenant lock. The preparations do not bind a child. The contexts of the recheck are acquired here too:
 * the write transaction holds the tenant lock every other write of the tenant waits for, so it only asks Privacy.
 */
export const prepareSymmyCustomerIntakePrivacy = Effect.fn('SymmyCustomerIntakePrivacy.prepare')(function* prepare(
  scope: OperationalScope,
  plan: SymmyPinnedJobPlan,
  preparation: Preparation,
) {
  const intake = yield* projectSymmyCustomerIntake(scope, plan);
  if (intake.requests.length === 0) {
    return { authorizedChecks: [], bindingCommitments: [], intake };
  }
  if (intake.admissions.length > 0) {
    yield* requireModuleOperation(customerIntakeAdmissionRequirement).pipe(Effect.mapError(unavailable));
  }
  yield* requireIntakeReadScope(scope, [customerIntakePrivacyRequirement]);
  const crypto = yield* SecureRandom.SecureRandom;
  const authorize = (uses: SymmyIntakeUses) => authorizeIntakeCheck(scope, crypto, uses);
  const bindingCommitments = yield* settleSymmyCustomerIntake(
    intake,
    {
      admit: (payload, idempotencyKey) => admitSubjects(scope, payload, idempotencyKey, crypto),
      check: (request) => authorize([request]).pipe(Effect.flatMap(readIntakeCheck)),
    },
    preparation,
  );
  const reads = yield* planSymmyIntakeReads(
    scope,
    yield* symmyCustomerIntakeRechecks(intake, bindingCommitments, preparation),
  );
  yield* requireIntakeReadScope(scope, readRequirements(reads));
  const authorizedChecks = yield* Effect.forEach(reads, authorize, { concurrency: PRIVACY_CHECK_CONCURRENCY });
  return { authorizedChecks, bindingCommitments, intake };
});

/** Asks Privacy again for every use; the first use it no longer allows refuses the whole intake. */
export const recheckSymmyCustomerIntake = (checks: readonly SymmyAuthorizedIntakeCheck[]) =>
  Effect.forEach(checks, readIntakeCheck, { concurrency: PRIVACY_CHECK_CONCURRENCY, discard: true });

/** The sealed Reads must be exactly those of the current intake and its commitments: none missing, extra or changed. */
export const requireSymmyIntakeCoverage = Effect.fn('SymmyCustomerIntakePrivacy.requireCoverage')(
  function* requireCoverage(
    scope: OperationalScope,
    intake: Effect.Success<ReturnType<typeof projectSymmyCustomerIntake>>,
    prepared: Pick<SymmyCustomerIntakePreparation, 'authorizedChecks' | 'bindingCommitments' | 'preparationId'>,
    actionInvocationId: string,
  ) {
    const expected = yield* planSymmyIntakeReads(
      scope,
      yield* symmyCustomerIntakeRechecks(intake, prepared.bindingCommitments, {
        invocationId: actionInvocationId,
        preparationId: prepared.preparationId,
      }),
    );
    return computeCanonicalValueHash(prepared.authorizedChecks.map(({ uses }) => uses)) ===
      computeCanonicalValueHash(expected)
      ? expected
      : yield* denied('request_outside_route');
  },
);

/** Rechecks Current Privacy inside Symmy's normal serialized write, but performs no nested write there. */
export const requireSymmyCustomerIntakePrivacy = Effect.fn('SymmyCustomerIntakePrivacy.require')(
  function* requirePrivacy(scope: OperationalScope, plan: SymmyPinnedJobPlan, actionInvocationId: string) {
    const intake = yield* projectSymmyCustomerIntake(scope, plan);
    if (intake.requests.length === 0) {
      return Option.none();
    }
    const prepared = yield* Effect.serviceOption(SymmyPreparedCustomerIntake);
    if (Option.isNone(prepared)) {
      return yield* unavailable();
    }
    const selected = yield* prepared.value.verify({ actionInvocationId, intake, scope });
    const reads = yield* requireSymmyIntakeCoverage(scope, intake, selected, actionInvocationId);
    yield* requireIntakeReadScope(scope, readRequirements(reads));
    yield* recheckSymmyCustomerIntake(selected.authorizedChecks);
    return intake.admissions.some(hasChildren)
      ? Option.some({
          sourceBindingCommitments: selected.bindingCommitments,
          sourcePreparationId: selected.preparationId,
        })
      : Option.none();
  },
);
