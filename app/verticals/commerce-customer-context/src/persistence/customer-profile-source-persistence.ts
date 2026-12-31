import {
  acquireSourceSyncProcessingPermit,
  requireSourceSyncProcessingPermit,
  sourceSyncProcessingSelected,
} from '../integrations/source-sync-processing.ts';
import type { CommerceSourceProcessingAuthority } from '../integrations/source-sync-processing.ts';
import { CommerceOrganizationBusinessEligibility } from '../integrations/organization-business-eligibility.ts';
import {
  OrganizationProfileSourceCurrentSchema,
  OrganizationProfileSourceCreateSchema,
  OrganizationProfileSourceReceiptSchema,
  ORGANIZATION_PROFILE_SOURCE_CURRENT_FIELDS,
  ORGANIZATION_PROFILE_SOURCE_CURRENT_VERSION,
  ORGANIZATION_PROFILE_SOURCE_RECEIPT_FIELDS,
  ORGANIZATION_PROFILE_SOURCE_RECEIPT_VERSION,
} from '../../shared/domain/organization-profile-source.ts';
import {
  defineScopedRoutine,
  ReadHandlerNotFound,
  ReadHandlerUnavailable,
  ReadPermissionDenied,
  requireModuleOperation,
  OperationContextUnavailable,
  trustedNow,
} from '@app/core-runtime';
import type { OperationalScope, ReadServiceFactory, ScopedTransactionExecutor } from '@app/core-runtime';
import { readScopedAdmittedWorkload } from '@app/core-runtime/access/enforcement';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { readVerifiedGatewayRecovery } from '@app/core-runtime/auth/system-principal-context-provenance';
import { isNativeCustomerPage } from '../integrations/source-delegation-subject.ts';
import { Array as Arr, DateTime, Effect, Match, Option, Predicate, Schema } from 'effect';
import type { Result } from 'effect';
import {
  CustomerProfileSourceResponseSchema,
  CustomerProfileSourceReceiptSchema,
  CustomerProfileSourceItemSchema,
} from '../../shared/apis/customer-profile-source.ts';
import type {
  CustomerProfileSourceFurtherResult,
  CustomerProfileSourceRequest,
  CustomerProfileSourceResponse,
  CustomerProfileSourceItem,
} from '../../shared/apis/customer-profile-source.ts';
import { CustomerProfileSourcePageResponseSchema } from '../../shared/apis/customer-profile-source-page.ts';
import { CustomerProfileSourcePartiesResponseSchema } from '../../shared/apis/customer-profile-source-parties.ts';
import type {
  CustomerProfileSourcePartiesRequest,
  CustomerProfileSourcePartiesResponse,
} from '../../shared/apis/customer-profile-source-parties.ts';
import type {
  CustomerProfileSourcePageRequest,
  CustomerProfileSourcePageResponse,
} from '../../shared/apis/customer-profile-source-page.ts';
import type { CustomerProfileSourceAssertion } from '../../shared/domain/customer-profile-source.ts';
import { CommerceSourceProcessingEligibility } from '../integrations/source-processing-eligibility.ts';
import type { CommerceSourceProcessingRequest } from '../integrations/source-processing-eligibility.ts';
import { CommerceSourceProcessingRejected } from '../integrations/source-processing-rejected.ts';
import { SOURCE_ADMISSION_SET_MAX } from '@app/party-registry/apis/source-admission-set';
import { SOURCE_PROCESSING_ELIGIBILITY_SET_MAX } from '@app/privacy-contracts/source-processing-eligibility-set';
import { CommerceSourceProfileOwnerProof } from '../integrations/source-profile-owner-proof.ts';
import type { SourceProfileAdmission, SourceProfileAdmissionItem } from '../integrations/source-profile-owner-proof.ts';
import { readSourceProfileAddresses } from './source-profile-addresses.ts';

const storedSourceResponseSchema = Schema.Union([
  CustomerProfileSourceResponseSchema.members[0],
  CustomerProfileSourceResponseSchema.members[1],
  CustomerProfileSourceResponseSchema.members[2],
  Schema.TaggedStruct('RECEIPT', {
    current: CustomerProfileSourceItemSchema,
    receipt: CustomerProfileSourceReceiptSchema,
  }),
]);
type StoredSourceResponse = typeof storedSourceResponseSchema.Type;

const OWNER_MODULE_KEY = 'commerce.customer-context';
const DATABASE_SCHEMA = 'commerce_customer_context';
const SOURCE_READ_ROUTINE_KEY = 'customer-profile-source.read';
const SOURCE_RECOVERY_OPERATION = 'customer-profile-source.recover';
/** The dependency requirement keys of one read entrypoint: each entrypoint declares and executes its own. */
interface SourceReadRequirements {
  readonly counterparty: string;
  readonly counterpartyPerson: string;
  readonly organization: string;
  readonly party: string;
  readonly privacy: string;
  /** The two set calls a CURRENT read of several customers may make; an entrypoint without them asks for each alone. */
  readonly sets?: SourceSetRequirements;
}
/** The two owner calls that prove several source-sync customers at once. */
interface SourceSetRequirements {
  readonly admissions: string;
  readonly privacy: string;
}
const sourceReadRequirements: SourceReadRequirements = {
  counterparty: 'commerce.customer-context.requirement.customer-profile-source-counterparty',
  counterpartyPerson: 'commerce.customer-context.requirement.customer-profile-source-counterparty-person',
  organization: 'commerce.customer-context.requirement.customer-profile-source-organization',
  party: 'commerce.customer-context.requirement.customer-profile-source-party',
  privacy: 'commerce.customer-context.requirement.customer-profile-source-privacy',
  sets: {
    admissions: 'commerce.customer-context.requirement.customer-profile-source-admissions',
    privacy: 'commerce.customer-context.requirement.customer-profile-source-privacy-set',
  },
};
const membershipSourceReadRequirements: SourceReadRequirements = {
  counterparty: 'commerce.customer-context.requirement.membership-customer-source-counterparty',
  counterpartyPerson: 'commerce.customer-context.requirement.membership-customer-source-party',
  organization: 'commerce.customer-context.requirement.org-membership-write-privacy',
  party: 'commerce.customer-context.requirement.membership-customer-source-party',
  privacy: 'commerce.customer-context.requirement.membership-source-write-privacy',
};
const sourcePageReadRequirements: SourceReadRequirements = {
  counterparty: 'commerce.customer-context.requirement.customer-profile-source-page-counterparty',
  counterpartyPerson: 'commerce.customer-context.requirement.customer-profile-source-page-counterparty-person',
  organization: 'commerce.customer-context.requirement.customer-profile-source-page-organization',
  party: 'commerce.customer-context.requirement.customer-profile-source-page-party',
  privacy: 'commerce.customer-context.requirement.customer-profile-source-page-privacy',
};
/** The two owner calls a source-sync page makes for all of its customers at once. */
const sourcePageSetRequirements: SourceSetRequirements = {
  admissions: 'commerce.customer-context.requirement.customer-profile-source-page-admissions',
  privacy: 'commerce.customer-context.requirement.customer-profile-source-page-privacy-set',
};

const sourceReadRoutine = defineScopedRoutine({
  name: 'read_customer_profile_source',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ outcome: Schema.String, result: Schema.Unknown }),
  routineKey: SOURCE_READ_ROUTINE_KEY,
  schema: DATABASE_SCHEMA,
});
const sourcePageRoutine = defineScopedRoutine({
  name: 'read_customer_profile_source_page',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ outcome: Schema.String, result: Schema.Unknown }),
  routineKey: 'customer-profile-source.page-read',
  schema: DATABASE_SCHEMA,
});
const associationsRoutine = defineScopedRoutine({
  name: 'read_customer_profile_source_associations',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ outcome: Schema.String, result: Schema.Unknown }),
  routineKey: 'customer-profile-source.associations',
  schema: DATABASE_SCHEMA,
});
const routeNotAuthorized = 'The current route does not authorize this source Profile read';

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'Current source Profile evidence is unavailable',
    }),
    'cause',
    { configurable: true, value: cause },
  );
/** Whether the source-sync owner path is selected; an invalid selection is unavailable evidence. */
const sourceSyncSelected = sourceSyncProcessingSelected.pipe(Effect.mapError(unavailable));

type ExactSourceTargets = Pick<
  CustomerProfileSourcePageRequest,
  'issuer' | 'namespace' | 'recordType' | 'mappingRevision' | 'route'
> & { readonly targets: NonNullable<CustomerProfileSourcePageRequest['targets']> };
/** Exact bounded metadata candidates under the independently verified EXISTING source-reader principal. */
export const readCustomerSourceAssociationCandidates = Effect.fn('CustomerProfileSource.associationCandidates')(
  function* associationCandidates(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
    input: ExactSourceTargets,
  ): Effect.fn.Return<readonly CustomerProfileSourceItem[], ReadHandlerUnavailable | ReadPermissionDenied> {
    const [row] = yield* transaction
      .invoke(associationsRoutine, [scope.principalId, input])
      .pipe(Effect.mapError(unavailable));
    if (row?.outcome === 'SOURCE_AUTHORITY_DENIED') {
      return yield* new ReadPermissionDenied({ code: 'read_permission_denied', reason: routeNotAuthorized });
    }
    if (row?.outcome !== 'AVAILABLE') {
      return yield* unavailable();
    }
    const items = yield* Schema.decodeUnknownEffect(Schema.Array(CustomerProfileSourceItemSchema), {
      onExcessProperty: 'error',
    })(row.result).pipe(Effect.mapError(unavailable));
    if (
      items.length > input.targets.length ||
      items.some(
        (item) =>
          item.source.issuer !== input.issuer ||
          item.source.namespace !== input.namespace ||
          item.source.recordType !== input.recordType ||
          item.source.mappingRevision !== input.mappingRevision ||
          item.source.route.id !== input.route.id ||
          item.source.route.revision !== input.route.revision ||
          item.profile.state !== 'ACTIVE' ||
          !input.targets.some(
            ({ partyRef, profileRef }) =>
              profileRef.tenantId === scope.tenantId &&
              partyRef.tenantId === scope.tenantId &&
              item.profile.profileRef.tenantId === scope.tenantId &&
              item.partyRef.tenantId === scope.tenantId &&
              profileRef.kind === item.profile.profileRef.kind &&
              profileRef.resourceId === item.profile.profileRef.resourceId &&
              partyRef.resourceId === item.partyRef.resourceId,
          ),
      )
    ) {
      return yield* unavailable();
    }
    return items;
  },
);
/**
 * Items of one source Profile page proved at once. The page transaction holds one connection and each in-flight item
 * briefly uses one more for Privacy's read back, so four in flight stay inside the `ownerRequest` pool of 8.
 */
const SOURCE_PAGE_ITEM_CONCURRENCY = 4;
const sourcePartiesRoutine = defineScopedRoutine({
  name: 'read_customer_profile_source_parties',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ outcome: Schema.String, result: Schema.Unknown }),
  routineKey: 'customer-profile-source.parties-read',
  schema: DATABASE_SCHEMA,
});
const organizationReceiptResultSchema = Schema.Struct({
  current: Schema.Struct({
    counterpartyRef: OrganizationProfileSourceCreateSchema.fields.subject.fields.counterpartyRef,
    partyRef: OrganizationProfileSourceCurrentSchema.fields.partyRef,
    profileRevision: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  receipt: OrganizationProfileSourceReceiptSchema,
});
const organizationReceiptRoutine = defineScopedRoutine({
  name: 'read_organization_customer_profile_source_receipt',
  ownerModuleKey: OWNER_MODULE_KEY,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ outcome: Schema.String, result: Schema.Unknown }),
  routineKey: 'customer-profile-source.organization-receipt',
  schema: DATABASE_SCHEMA,
});
/** Privacy's own current decision against one exact source Profile. It carries nothing of that decision. */
export class CustomerProfileSourceRefused extends Schema.TaggedError<CustomerProfileSourceRefused>()(
  'CustomerProfileSourceRefused',
  {},
) {}
/**
 * Only Privacy's typed DENIED for the exact source is a refusal of that customer. An outage, a failed delegation, a
 * missing binding or any other cause says nothing about the customer and stays unavailable.
 */
export const customerProfileSourcePrivacyFailure = (cause: unknown) =>
  Schema.is(CommerceSourceProcessingRejected)(cause) && cause.code === 'DENIED'
    ? new CustomerProfileSourceRefused()
    : unavailable(cause);
/**
 * A Counterparty without organization authority is read as its person. That person's refusal stays the refusal; every
 * other failure of the fallback is unavailable evidence that keeps both causes.
 */
export const customerProfileSourcePersonFallbackFailure = (
  organization: ReadHandlerUnavailable,
  person: CustomerProfileSourceRefused | ReadHandlerUnavailable,
) => (Schema.is(CustomerProfileSourceRefused)(person) ? person : unavailable({ organization, person }));
/** The CURRENT answer of one projected item: its refusal is the REFUSED result, never a problem of the endpoint. */
export const customerProfileSourceCurrentResult = <Item, E, R>(
  projected: Effect.Effect<Item, CustomerProfileSourceRefused | E, R>,
) =>
  projected.pipe(
    Effect.map((item) => ({ _tag: 'CURRENT' as const, item })),
    Effect.catchIf(Schema.is(CustomerProfileSourceRefused), () => Effect.succeed({ _tag: 'REFUSED' as const })),
  );

export interface CustomerProfileSourceReadServices {
  readonly readSource: (
    input: CustomerProfileSourceRequest,
  ) => Effect.Effect<
    CustomerProfileSourceResponse,
    ReadHandlerNotFound | ReadHandlerUnavailable | ReadPermissionDenied
  >;
}
export interface CustomerProfileSourcePageReadServices {
  readonly readPage: (
    input: CustomerProfileSourcePageRequest,
  ) => Effect.Effect<CustomerProfileSourcePageResponse, ReadHandlerUnavailable | ReadPermissionDenied>;
}

export interface CustomerProfileSourcePartiesReadServices {
  readonly readParties: (
    input: CustomerProfileSourcePartiesRequest,
  ) => Effect.Effect<CustomerProfileSourcePartiesResponse, ReadHandlerUnavailable | ReadPermissionDenied>;
}

/** The exact Privacy request of one source Profile use. */
const sourceProfilePrivacyRequest = (
  source: CustomerProfileSourceAssertion,
  item: CustomerProfileSourceItem,
  operation: string,
): CommerceSourceProcessingRequest => ({
  operation,
  partySourceReference: item.partySourceReference,
  source: {
    issuer: source.issuer,
    namespace: source.namespace,
    occurrenceId: source.occurrenceId,
    recordId: source.recordId,
    recordType: source.recordType,
    routeRef: source.route.id,
  },
  target: {
    kind:
      item.profile.profileRef.kind === 'RETAIL'
        ? ('RETAIL_CUSTOMER_PROFILE' as const)
        : ('COUNTERPARTY_PURCHASING_PROFILE' as const),
    resourceId: item.profile.profileRef.resourceId,
  },
});

/** The Party owner admission an item's customer kind asks for, with the exact source reference of its Party. */
const sourceProfileAdmissionItem = (item: CustomerProfileSourceItem): SourceProfileAdmissionItem =>
  item.profile.subject.kind === 'RETAIL'
    ? { kind: 'RETAIL', partyRef: item.partyRef, partySourceReference: item.partySourceReference }
    : {
        counterpartyResourceId: item.profile.subject.counterpartyRef.resourceId,
        kind: 'COUNTERPARTY',
        partySourceReference: item.partySourceReference,
      };

const currentSourceAdmission = (
  item: CustomerProfileSourceItem,
  admission: SourceProfileAdmission,
  legalEntityId: string | undefined,
) => {
  const { subject } = item.profile;
  const retail = admission.kind === 'RETAIL' ? admission.proof : undefined;
  const counterparty = admission.kind === 'COUNTERPARTY' ? admission.proof : undefined;
  const retailAdmission =
    subject.kind === 'RETAIL' &&
    subject.partyRef.resourceId === item.partyRef.resourceId &&
    subject.sellingLegalEntityRef.resourceId === legalEntityId &&
    retail?.outcome === 'CURRENT_PARTY_RESOLVED' &&
    retail.partyResourceId === item.partyRef.resourceId
      ? retail.currentAdmission
      : undefined;
  const counterpartyAdmission =
    subject.kind === 'COUNTERPARTY' &&
    counterparty?.outcome === 'ELIGIBLE' &&
    counterparty.partyResourceId === item.partyRef.resourceId
      ? counterparty.currentAdmission
      : undefined;
  return retailAdmission ?? counterpartyAdmission;
};

/** The exact source-sync permit one decision of a Privacy set carries. */
const decidedPermit = (
  scope: OperationalScope,
  request: CommerceSourceProcessingRequest,
  decision: Result.Result<CommerceSourceProcessingAuthority, CommerceSourceProcessingRejected>,
  now: string,
) =>
  Effect.fromResult(decision).pipe(
    Effect.flatMap((authority) => requireSourceSyncProcessingPermit(scope, request, authority, now)),
  );

/** What a source-sync read discloses of a proved customer. */
const sourceSyncItem = ({ icoAuthority: _classification, ...item }: CustomerProfileSourceItem) => ({
  ...item,
  sourceProcessingMode: 'SOURCE_SYNC' as const,
});

const readPeers = Effect.all(
  { privacy: CommerceSourceProcessingEligibility, proof: CommerceSourceProfileOwnerProof },
  { concurrency: 2 },
);
type ReadPeers = Effect.Success<typeof readPeers>;
const makeSourceReadServices = Effect.fn('CustomerProfileSourceRead.services')(function* sourceProfileReadServices(
  requirements: SourceReadRequirements,
  transaction: Parameters<ReadServiceFactory<CustomerProfileSourceReadServices>>[0],
  scope: Parameters<ReadServiceFactory<CustomerProfileSourceReadServices>>[1],
  { privacy, proof }: ReadPeers,
) {
  const organizationBusiness = yield* Effect.serviceOption(CommerceOrganizationBusinessEligibility);
  if (scope.legalEntityId === undefined) {
    return yield* new OperationContextUnavailable({
      code: 'operation_context_unavailable',
      reason: 'Source Profile reads require a trusted Legal Entity',
    });
  }
  const privacyDecision = Effect.fn('CustomerProfileSourceRead.privacy')(function* privacyDecision(
    source: CustomerProfileSourceAssertion,
    item: CustomerProfileSourceItem,
    operation: string,
  ) {
    const request = sourceProfilePrivacyRequest(source, item, operation);
    if (yield* sourceSyncProcessingSelected) {
      return yield* acquireSourceSyncProcessingPermit(
        scope,
        request,
        Effect.suspend(() => privacy.check(scope, request, requirements.privacy)),
      );
    }
    return yield* privacy.check(scope, request, requirements.privacy);
  });
  const privacyCheck = (source: CustomerProfileSourceAssertion, item: CustomerProfileSourceItem, operation: string) =>
    privacyDecision(source, item, operation).pipe(Effect.mapError(unavailable));
  const currentAdmissionForItem = Effect.fn('CustomerProfileSourceRead.currentAdmission')(
    function* currentAdmissionForItem(item: CustomerProfileSourceItem) {
      if (item.profile.subject.kind === 'RETAIL') {
        yield* requireModuleOperation(requirements.party).pipe(Effect.mapError(unavailable));
        if (
          item.profile.subject.partyRef.resourceId !== item.partyRef.resourceId ||
          item.profile.subject.sellingLegalEntityRef.resourceId !== scope.legalEntityId
        ) {
          return yield* unavailable();
        }
        const result = yield* proof
          .retail(scope, item.partyRef, item.source, item.partySourceReference, requirements.party)
          .pipe(Effect.mapError(unavailable));
        if (result.outcome !== 'CURRENT_PARTY_RESOLVED' || result.partyResourceId !== item.partyRef.resourceId) {
          return yield* unavailable();
        }
        return result.currentAdmission;
      }
      yield* requireModuleOperation(requirements.counterparty).pipe(Effect.mapError(unavailable));
      const result = yield* proof
        .counterparty(
          scope,
          item.profile.subject.counterpartyRef.resourceId,
          item.source,
          item.partySourceReference,
          requirements.counterparty,
        )
        .pipe(Effect.mapError(unavailable));
      if (result.outcome !== 'ELIGIBLE' || result.partyResourceId !== item.partyRef.resourceId) {
        return yield* unavailable();
      }
      if (yield* sourceSyncSelected) {
        return result.currentAdmission;
      }
      const personKey = requirements.counterpartyPerson;
      yield* requireModuleOperation(personKey).pipe(Effect.mapError(unavailable));
      const person = yield* proof
        .retail(scope, item.partyRef, item.source, item.partySourceReference, personKey)
        .pipe(Effect.mapError(unavailable));
      if (person.outcome !== 'CURRENT_PARTY_RESOLVED' || person.partyResourceId !== item.partyRef.resourceId) {
        return yield* unavailable();
      }
      return result.currentAdmission;
    },
  );
  const requireItemScope = Effect.fn('CustomerProfileSourceRead.requireItemScope')(function* requireItemScope(
    item: CustomerProfileSourceItem,
  ) {
    yield* requireModuleOperation(requirements.privacy).pipe(Effect.mapError(unavailable));
    if (
      item.profile.profileRef.tenantId !== scope.tenantId ||
      item.partyRef.tenantId !== scope.tenantId ||
      item.profile.subject.kind !== item.profile.profileRef.kind
    ) {
      return yield* unavailable();
    }
    return yield* Effect.void;
  });
  const admitItem = Effect.fn('CustomerProfileSourceRead.admitItem')(function* admitItem(
    item: CustomerProfileSourceItem,
  ) {
    const currentAdmission = yield* currentAdmissionForItem(item);
    if (
      currentAdmission.partyRef.resourceId !== item.partyRef.resourceId ||
      currentAdmission.partyRef.tenantId !== scope.tenantId ||
      computeCanonicalValueHash(currentAdmission.sourceReference) !==
        computeCanonicalValueHash(item.partySourceReference)
    ) {
      return yield* unavailable();
    }
    return currentAdmission;
  });
  const checkItem = Effect.fn('CustomerProfileSourceRead.checkItem')(function* checkItem(
    item: CustomerProfileSourceItem,
  ) {
    yield* requireItemScope(item);
    const currentAdmission = yield* admitItem(item);
    yield* privacyCheck(item.source, item, SOURCE_READ_ROUTINE_KEY);
    return currentAdmission;
  });
  /** The same checks for a current item, with Privacy's refusal of that exact source kept apart from unavailability. */
  const checkRefusableItem = Effect.fn('CustomerProfileSourceRead.checkRefusableItem')(function* checkRefusableItem(
    item: CustomerProfileSourceItem,
  ) {
    yield* requireItemScope(item);
    // A Counterparty might be an organization: the personal fallback must first establish a person,
    // or an unrelated denied personal use would misclassify an unavailable business decision.
    if (item.profile.subject.kind === 'COUNTERPARTY') {
      yield* admitItem(item);
    }
    // For a known Retail person, ask Privacy before resolving further personal data at Party. After a customer-only grant end,
    // its definitive REFUSED is not a transient failure to obtain the dependent Party projection.
    yield* privacyDecision(item.source, item, SOURCE_READ_ROUTINE_KEY).pipe(
      Effect.mapError(customerProfileSourcePrivacyFailure),
    );
    if (item.profile.subject.kind === 'RETAIL') {
      yield* admitItem(item);
    }
    return yield* Effect.void;
  });
  const checkOriginalRecovery = Effect.fn('CustomerProfileSourceRead.checkOriginalRecovery')(
    function* checkOriginalRecovery(
      receipt: {
        readonly actionInvocationId: string;
        readonly actorPrincipalId: string;
      },
      expectedActionKey: string,
    ) {
      const sourceReadAdmitted = yield* readScopedAdmittedWorkload(
        transaction,
        scope,
        'commerce.customer-context.source-read',
      ).pipe(Effect.mapError(unavailable));
      const recovery = readVerifiedGatewayRecovery(scope);
      if (
        ((sourceReadAdmitted || scope.authMethod === 'system') && recovery === undefined) ||
        (recovery?.originalPrincipalId ?? scope.principalId) !== receipt.actorPrincipalId ||
        (recovery !== undefined &&
          (recovery.originalActionInvocationId !== receipt.actionInvocationId ||
            recovery.originalActionKey !== expectedActionKey))
      ) {
        return yield* unavailable();
      }
      return yield* Effect.void;
    },
  );
  const recoverMinimalReceipt = Effect.fn('CustomerProfileSourceRead.recoverMinimal')(function* recoverMinimalReceipt(
    result: StoredSourceResponse,
  ) {
    const receipt = Match.value(result).pipe(
      Match.tag('RECEIPT', (value) => value.receipt),
      Match.orElse(() => null),
    );
    if (receipt === null || receipt.profileKind !== 'RETAIL') {
      return yield* unavailable();
    }
    yield* checkOriginalRecovery(receipt, 'commerce.customer-context.ensure-retail-customer-profile');
    const original = receipt.intent.source;
    const originalPartyReference = receipt.intent.partySourceReference;
    if (
      original === undefined ||
      originalPartyReference === undefined ||
      receipt.result.outcome !== 'PROFILE_CREATED' ||
      receipt.result.sourceEffect?.effectId !== original.effectId ||
      receipt.result.profileRef.tenantId !== scope.tenantId ||
      receipt.intent.subject.partyRef.tenantId !== scope.tenantId ||
      receipt.intent.subject.sellingLegalEntityRef.resourceId !== scope.legalEntityId
    ) {
      return yield* unavailable();
    }
    yield* requireModuleOperation(requirements.party).pipe(Effect.mapError(unavailable));
    const admission = yield* proof
      .retail(scope, receipt.intent.subject.partyRef, original, originalPartyReference, requirements.party)
      .pipe(Effect.mapError(unavailable));
    if (
      admission.outcome !== 'CURRENT_PARTY_RESOLVED' ||
      admission.partyResourceId !== receipt.intent.subject.partyRef.resourceId ||
      admission.currentAdmission.partyRef.resourceId !== receipt.intent.subject.partyRef.resourceId ||
      admission.currentAdmission.partyRef.tenantId !== scope.tenantId ||
      computeCanonicalValueHash(admission.currentAdmission.sourceReference) !==
        computeCanonicalValueHash(originalPartyReference)
    ) {
      return yield* unavailable();
    }
    yield* requireModuleOperation(requirements.privacy).pipe(Effect.mapError(unavailable));
    yield* privacy
      .check(
        scope,
        {
          operation: 'PROFILE_CREATE',
          partySourceReference: originalPartyReference,
          source: {
            issuer: original.issuer,
            namespace: original.namespace,
            occurrenceId: original.occurrenceId,
            recordId: original.recordId,
            recordType: original.recordType,
            routeRef: original.route.id,
          },
          target: { kind: 'PARTY', resourceId: receipt.intent.subject.partyRef.resourceId },
        },
        requirements.privacy,
      )
      .pipe(Effect.mapError(unavailable));
    return { _tag: 'MINIMAL_RECEIPT' as const, currentAdmission: admission.currentAdmission, receipt };
  });
  const projectOrganizationItem = Effect.fn('CustomerProfileSourceRead.organizationCurrent')(
    function* organizationCurrent(item: CustomerProfileSourceItem) {
      if (
        Option.isNone(organizationBusiness) ||
        item.profile.subject.kind !== 'COUNTERPARTY' ||
        item.profile.profileRef.kind !== 'COUNTERPARTY'
      ) {
        return yield* unavailable();
      }
      const safe = yield* Schema.decodeUnknownEffect(OrganizationProfileSourceCurrentSchema)({
        partyRef: item.partyRef,
        partySourceReference: item.partySourceReference,
        profile: {
          profileRef: item.profile.profileRef,
          revision: item.profile.revision,
          state: item.profile.state,
          subject: { counterpartyRef: item.profile.subject.counterpartyRef, kind: 'COUNTERPARTY' },
        },
        source: item.source,
      }).pipe(Effect.mapError(unavailable));
      const profileRef = {
        moduleId: safe.profile.profileRef.moduleId,
        resourceId: safe.profile.profileRef.resourceId,
        resourceType: safe.profile.profileRef.resourceType,
        tenantId: safe.profile.profileRef.tenantId,
      };
      const authority = yield* organizationBusiness.value
        .check(
          scope,
          {
            consumerModuleId: OWNER_MODULE_KEY,
            expectedProfileRevision: safe.profile.revision,
            fields: ORGANIZATION_PROFILE_SOURCE_CURRENT_FIELDS,
            inputDigest: computeCanonicalValueHash(
              yield* Schema.encodeEffect(OrganizationProfileSourceCurrentSchema)(safe).pipe(
                Effect.mapError(unavailable),
              ),
            ),
            kind: 'COUNTERPARTY_PROFILE',
            operation: SOURCE_READ_ROUTINE_KEY,
            profileRef,
            profileSource: safe.source,
            projectionVersion: ORGANIZATION_PROFILE_SOURCE_CURRENT_VERSION,
            sourceReference: safe.partySourceReference,
          },
          requirements.organization,
        )
        .pipe(Effect.mapError(unavailable));
      if (
        authority.liveProof.kind !== 'COUNTERPARTY_PROFILE' ||
        authority.liveProof.profile.partyRef.resourceId !== safe.partyRef.resourceId ||
        authority.liveProof.profile.counterpartyRef.resourceId !== safe.profile.subject.counterpartyRef.resourceId
      ) {
        return yield* unavailable();
      }
      // The internal note is the source's own text, not a governed Organization business field.
      const current = { ...safe, icoAuthority: 'ORGANIZATION' as const };
      return item.note === undefined ? current : { ...current, note: item.note };
    },
  );
  /**
   * Whether the Party owner still admits the item's Party as a current customer of the company. A Profile whose
   * Party or Counterparty was archived, or whose customer role ended, is not current: a page leaves it out instead of
   * failing for every other customer. `count` still counts it.
   */
  const partyStillCurrent = Effect.fn('CustomerProfileSourceRead.partyStillCurrent')(function* partyStillCurrent(
    item: CustomerProfileSourceItem,
  ) {
    if (item.profile.subject.kind === 'RETAIL') {
      yield* requireModuleOperation(requirements.party).pipe(Effect.mapError(unavailable));
      const person = yield* proof
        .retail(scope, item.partyRef, item.source, item.partySourceReference, requirements.party)
        .pipe(Effect.mapError(unavailable));
      return person.outcome === 'CURRENT_PARTY_RESOLVED';
    }
    yield* requireModuleOperation(requirements.counterparty).pipe(Effect.mapError(unavailable));
    const counterparty = yield* proof
      .counterparty(
        scope,
        item.profile.subject.counterpartyRef.resourceId,
        item.source,
        item.partySourceReference,
        requirements.counterparty,
      )
      .pipe(Effect.mapError(unavailable));
    return counterparty.outcome === 'ELIGIBLE';
  });
  /**
   * The checks of checkItem and partyStillCurrent on an admission the Party owner already answered: a customer whose
   * Party or Counterparty is no longer current is left out (none), a current one that fails any check fails the page.
   */
  const currentPageItem = Effect.fn('CustomerProfileSourceRead.currentPageItem')(function* currentItem(
    item: CustomerProfileSourceItem,
    admission: SourceProfileAdmission | undefined,
  ) {
    if (admission === undefined) {
      return yield* unavailable();
    }
    const stillCurrent =
      admission.kind === 'RETAIL'
        ? admission.proof.outcome === 'CURRENT_PARTY_RESOLVED'
        : admission.proof.outcome === 'ELIGIBLE';
    if (!stillCurrent) {
      return Option.none<CustomerProfileSourceItem>();
    }
    if (
      item.profile.profileRef.tenantId !== scope.tenantId ||
      item.partyRef.tenantId !== scope.tenantId ||
      item.profile.subject.kind !== item.profile.profileRef.kind
    ) {
      return yield* unavailable();
    }
    const currentAdmission = currentSourceAdmission(item, admission, scope.legalEntityId);
    if (
      currentAdmission === undefined ||
      currentAdmission.partyRef.resourceId !== item.partyRef.resourceId ||
      currentAdmission.partyRef.tenantId !== scope.tenantId ||
      computeCanonicalValueHash(currentAdmission.sourceReference) !==
        computeCanonicalValueHash(item.partySourceReference)
    ) {
      return yield* unavailable();
    }
    return Option.some(item);
  });
  const currentPageItems = Effect.fn('CustomerProfileSourceRead.currentPageItems')(function* currentItems(
    items: readonly CustomerProfileSourceItem[],
  ) {
    yield* requireModuleOperation(requirements.privacy).pipe(Effect.mapError(unavailable));
    yield* requireModuleOperation(sourcePageSetRequirements.admissions).pipe(Effect.mapError(unavailable));
    const admissions = yield* proof
      .admissionSet(scope, items.map(sourceProfileAdmissionItem), sourcePageSetRequirements.admissions)
      .pipe(Effect.mapError(unavailable));
    if (admissions.length !== items.length) {
      return yield* unavailable();
    }
    return Arr.getSomes(
      yield* Effect.forEach(items, (item, index) => currentPageItem(item, admissions[index]), {
        concurrency: 1,
      }),
    );
  });
  const projectSourceSyncPage = Effect.fn('CustomerProfileSourceRead.sourceSyncPage')(function* sourceSyncPage(
    items: readonly CustomerProfileSourceItem[],
    includeSourceAddresses: boolean,
  ) {
    const current = yield* currentPageItems(items);
    if (current.length > 0) {
      yield* requireModuleOperation(sourcePageSetRequirements.privacy).pipe(Effect.mapError(unavailable));
      const requests = current.map((item) => sourceProfilePrivacyRequest(item.source, item, SOURCE_READ_ROUTINE_KEY));
      // A page has no answer per item: a refused item leaves the whole page unavailable.
      const decisions = yield* privacy
        .checkSet(scope, requests, sourcePageSetRequirements.privacy)
        .pipe(Effect.mapError(unavailable));
      const now = DateTime.formatIso(yield* trustedNow.pipe(Effect.mapError(unavailable)));
      yield* Effect.forEach(
        requests,
        (request, index) => {
          const decision = decisions[index];
          return decision === undefined
            ? Effect.fail(unavailable())
            : decidedPermit(scope, request, decision, now).pipe(Effect.mapError(unavailable));
        },
        { concurrency: 1, discard: true },
      );
    }
    return yield* Effect.forEach(
      current,
      Effect.fnUntraced(function* project(item) {
        const selected = sourceSyncItem(item);
        return includeSourceAddresses
          ? {
              ...selected,
              sourceAddresses: yield* readSourceProfileAddresses(transaction, scope, selected, requirements.privacy),
            }
          : selected;
      }),
      { concurrency: 1 },
    );
  });
  const projectCurrentItem = Effect.fn('CustomerProfileSourceRead.projectCurrent')(function* projectCurrent(
    item: CustomerProfileSourceItem,
    includeSourceAddresses: boolean,
  ) {
    if (yield* sourceSyncSelected) {
      yield* checkRefusableItem(item);
      const selected = sourceSyncItem(item);
      return includeSourceAddresses
        ? {
            ...selected,
            sourceAddresses: yield* readSourceProfileAddresses(transaction, scope, selected, requirements.privacy),
          }
        : selected;
    }
    if (includeSourceAddresses) {
      return yield* new ReadPermissionDenied({
        code: 'read_permission_denied',
        reason: 'Source address values require current source-sync processing authority',
      });
    }
    if (item.profile.subject.kind === 'RETAIL') {
      yield* checkRefusableItem(item);
      return { ...item, icoAuthority: 'PERSONAL' as const };
    }
    return yield* projectOrganizationItem(item).pipe(
      Effect.catch((error) =>
        checkRefusableItem(item).pipe(
          Effect.mapError((personFailure) => customerProfileSourcePersonFallbackFailure(error, personFailure)),
          Effect.as({ ...item, icoAuthority: 'PERSONAL' as const }),
        ),
      ),
    );
  });
  /** A page has no answer per item: an item Privacy refuses leaves the whole page unavailable. */
  const projectPageItem = (item: CustomerProfileSourceItem, includeSourceAddresses: boolean) =>
    projectCurrentItem(item, includeSourceAddresses).pipe(
      Effect.mapError((failure) => (Schema.is(CustomerProfileSourceRefused)(failure) ? unavailable(failure) : failure)),
    );
  /** The answer of one asked record: a customer the set calls did not prove is judged alone. */
  const projectAskedItem = (item: CustomerProfileSourceItem, proved: ReadonlySet<CustomerProfileSourceItem>) =>
    customerProfileSourceCurrentResult(
      proved.has(item) ? Effect.succeed(sourceSyncItem(item)) : projectCurrentItem(item, false),
    );
  /** Evidence that cannot be proved leaves its own further record UNAVAILABLE and no other. */
  const projectFurtherItem = (item: CustomerProfileSourceItem, proved: ReadonlySet<CustomerProfileSourceItem>) =>
    projectAskedItem(item, proved).pipe(
      Effect.catchTag('ReadHandlerUnavailable', () => Effect.succeed({ _tag: 'UNAVAILABLE' as const })),
    );
  /** The items Privacy allows in one set call; a call that gives no decisions fails. */
  const allowedInSet = Effect.fn('CustomerProfileSourceRead.allowedInSet')(function* allowedInSet(
    items: readonly CustomerProfileSourceItem[],
    requirementKey: string,
  ) {
    yield* requireModuleOperation(requirementKey);
    const requests = items.map((item) => sourceProfilePrivacyRequest(item.source, item, SOURCE_READ_ROUTINE_KEY));
    const decisions = yield* privacy.checkSet(scope, requests, requirementKey);
    const now = DateTime.formatIso(yield* trustedNow.pipe(Effect.mapError(unavailable)));
    const permitted = yield* Effect.filter(
      Arr.zip(items, Arr.zip(requests, decisions)),
      ([, [request, decision]]) => decidedPermit(scope, request, decision, now).pipe(Effect.isSuccess),
      { concurrency: 1 },
    );
    return permitted.map(([item]) => item);
  });
  /** The items the Party owner admits in one set call; a call that gives no admissions fails. */
  const admittedInSet = Effect.fn('CustomerProfileSourceRead.admittedInSet')(function* admittedInSet(
    items: readonly CustomerProfileSourceItem[],
    requirementKey: string,
  ) {
    yield* requireModuleOperation(requirementKey);
    const admissions = yield* proof.admissionSet(scope, items.map(sourceProfileAdmissionItem), requirementKey);
    const current = yield* Effect.forEach(
      items,
      (item, index) => currentPageItem(item, admissions[index]).pipe(Effect.option, Effect.map(Option.flatten)),
      { concurrency: 1 },
    );
    return Arr.getSomes(current);
  });
  /**
   * The customers of a source-sync read that both owners prove in set calls: Privacy first, so Party resolves nobody
   * Privacy refuses. A set only ever proves. Every customer it leaves out, for any reason, is then judged alone, so a
   * refusal, a Party that is no longer current and an owner that cannot answer keep the answer of a single read.
   */
  const provedInSets = Effect.fn('CustomerProfileSourceRead.provedInSets')(
    function* provedInSets(items: readonly CustomerProfileSourceItem[]) {
      const { sets } = requirements;
      if (sets === undefined || items.length < 2 || !(yield* sourceSyncSelected)) {
        return [];
      }
      const scoped = yield* Effect.filter(items, (item) => requireItemScope(item).pipe(Effect.isSuccess), {
        concurrency: 1,
      });
      const allowed = yield* Effect.forEach(
        Arr.chunksOf(scoped, SOURCE_PROCESSING_ELIGIBILITY_SET_MAX),
        (chunk) => allowedInSet(chunk, sets.privacy).pipe(Effect.orElseSucceed(() => [])),
        { concurrency: SOURCE_PAGE_ITEM_CONCURRENCY },
      );
      const admitted = yield* Effect.forEach(
        Arr.chunksOf(allowed.flat(), SOURCE_ADMISSION_SET_MAX),
        (chunk) => admittedInSet(chunk, sets.admissions).pipe(Effect.orElseSucceed(() => [])),
        { concurrency: SOURCE_PAGE_ITEM_CONCURRENCY },
      );
      return admitted.flat();
    },
    Effect.orElseSucceed(() => []),
  );
  /** Each further record of a CURRENT request, in their order and each judged as the request's own record is. */
  const projectFurtherResults = (
    stored: readonly CustomerProfileSourceFurtherResult[],
    proved: ReadonlySet<CustomerProfileSourceItem>,
  ) =>
    Effect.forEach(
      stored,
      (answer) =>
        Match.value(answer).pipe(
          Match.tag('CURRENT', ({ item }) => projectFurtherItem(item, proved)),
          Match.orElse((other) => Effect.succeed(other)),
        ),
      { concurrency: SOURCE_PAGE_ITEM_CONCURRENCY },
    );
  const organizationRecoveryIdentity = Effect.fn('CustomerProfileSourceRead.organizationRecoveryIdentity')(
    function* organizationRecoveryIdentity() {
      const admitted = yield* readScopedAdmittedWorkload(
        transaction,
        scope,
        'commerce.customer-context.source-read',
      ).pipe(Effect.mapError(unavailable));
      const recovery = readVerifiedGatewayRecovery(scope);
      if (
        ((admitted || scope.authMethod === 'system') && recovery === undefined) ||
        (recovery !== undefined &&
          recovery.originalActionKey !== 'commerce.customer-context.create-counterparty-purchasing-profile')
      ) {
        return yield* unavailable();
      }
      return recovery;
    },
  );
  const checkOrganizationReceiptSourceSync = Effect.fnUntraced(function* checkOrganizationReceiptSourceSync({
    current,
    receipt: safe,
  }: typeof organizationReceiptResultSchema.Type) {
    if (current.counterpartyRef.resourceId !== safe.intent.subject.counterpartyRef.resourceId) {
      return yield* unavailable();
    }
    yield* requireModuleOperation(requirements.counterparty).pipe(Effect.mapError(unavailable));
    const native = yield* proof
      .counterparty(
        scope,
        current.counterpartyRef.resourceId,
        safe.intent.source,
        safe.intent.partySourceReference,
        requirements.counterparty,
      )
      .pipe(Effect.mapError(unavailable));
    if (native.outcome !== 'ELIGIBLE' || native.partyResourceId !== current.partyRef.resourceId) {
      return yield* unavailable();
    }
    yield* requireModuleOperation(requirements.privacy).pipe(Effect.mapError(unavailable));
    const request: CommerceSourceProcessingRequest = {
      operation: SOURCE_RECOVERY_OPERATION,
      partySourceReference: safe.intent.partySourceReference,
      source: {
        issuer: safe.intent.source.issuer,
        namespace: safe.intent.source.namespace,
        occurrenceId: safe.intent.source.occurrenceId,
        recordId: safe.intent.source.recordId,
        recordType: safe.intent.source.recordType,
        routeRef: safe.intent.source.route.id,
      },
      target: { kind: 'COUNTERPARTY_PURCHASING_PROFILE', resourceId: safe.result.profileRef.resourceId },
    };
    return yield* acquireSourceSyncProcessingPermit(
      scope,
      request,
      Effect.suspend(() => privacy.check(scope, request, requirements.privacy)),
    ).pipe(Effect.mapError(unavailable));
  });
  const recoverOrganizationReceipt = Effect.fn('CustomerProfileSourceRead.organizationReceipt')(
    function* organizationReceipt(input: CustomerProfileSourceRequest) {
      if (input.mode !== 'ORG_RECEIPT') {
        return yield* unavailable();
      }
      const recovery = yield* organizationRecoveryIdentity();
      const [row] = yield* transaction
        .invoke(organizationReceiptRoutine, [
          recovery?.originalPrincipalId ?? scope.principalId,
          recovery?.originalActionInvocationId ?? null,
          input,
        ])
        .pipe(Effect.mapError(unavailable));
      if (row?.outcome === 'NOT_FOUND') {
        return yield* new ReadHandlerNotFound({
          code: 'read_handler_not_found',
          reason: 'The exact original Organization Profile effect is unavailable',
        });
      }
      if (row?.outcome === 'SOURCE_AUTHORITY_DENIED') {
        return yield* new ReadPermissionDenied({
          code: 'read_permission_denied',
          reason: 'Current source authority does not admit this Organization Profile receipt',
        });
      }
      if (row?.outcome !== 'AVAILABLE') {
        return yield* unavailable();
      }
      const { current, receipt: safe } = yield* Schema.decodeUnknownEffect(organizationReceiptResultSchema, {
        onExcessProperty: 'error',
      })(row.result).pipe(Effect.mapError(unavailable));
      if (yield* sourceSyncSelected) {
        yield* checkOrganizationReceiptSourceSync({ current, receipt: safe });
        return { _tag: 'ORG_RECEIPT' as const, receipt: safe };
      }
      if (Option.isNone(organizationBusiness)) {
        return yield* unavailable();
      }
      const authority = yield* organizationBusiness.value
        .check(
          scope,
          {
            consumerModuleId: OWNER_MODULE_KEY,
            expectedProfileRevision: current.profileRevision,
            fields: ORGANIZATION_PROFILE_SOURCE_RECEIPT_FIELDS,
            inputDigest: computeCanonicalValueHash(
              yield* Schema.encodeEffect(OrganizationProfileSourceReceiptSchema)(safe).pipe(
                Effect.mapError(unavailable),
              ),
            ),
            kind: 'COUNTERPARTY_PROFILE',
            operation: SOURCE_RECOVERY_OPERATION,
            profileRef: safe.result.profileRef,
            profileSource: safe.intent.source,
            projectionVersion: ORGANIZATION_PROFILE_SOURCE_RECEIPT_VERSION,
            sourceReference: safe.intent.partySourceReference,
          },
          requirements.organization,
        )
        .pipe(Effect.mapError(unavailable));
      if (
        authority.liveProof.kind !== 'COUNTERPARTY_PROFILE' ||
        authority.liveProof.profile.partyRef.resourceId !== current.partyRef.resourceId ||
        authority.liveProof.profile.counterpartyRef.resourceId !== safe.intent.subject.counterpartyRef.resourceId ||
        current.counterpartyRef.resourceId !== safe.intent.subject.counterpartyRef.resourceId
      ) {
        return yield* unavailable();
      }
      return { _tag: 'ORG_RECEIPT' as const, receipt: safe };
    },
  );
  // Standing grants need individual Privacy proofs before Party resolution. A failed check is only
  // omitted when the Party is no longer current, just as in projectCurrentPageItem.
  const checkStandingRetail = (item: CustomerProfileSourceItem) =>
    requireItemScope(item).pipe(
      Effect.andThen(privacyCheck(item.source, item, SOURCE_READ_ROUTINE_KEY)),
      Effect.as(Option.some(item)),
      Effect.catchTag('ReadHandlerUnavailable', (failure) =>
        partyStillCurrent(item).pipe(
          Effect.flatMap((current) => (current ? Effect.fail(failure) : Effect.succeedNone)),
        ),
      ),
    );
  /** A listed page item whose Party or Counterparty is no longer current is left out instead of failing the page. */
  const projectCurrentPageItem = (item: CustomerProfileSourceItem, includeSourceAddresses: boolean) =>
    projectPageItem(item, includeSourceAddresses).pipe(
      Effect.map(Option.some),
      Effect.catchTag('ReadHandlerUnavailable', (failure) =>
        partyStillCurrent(item).pipe(
          Effect.flatMap((current) => (current ? Effect.fail(failure) : Effect.succeedNone)),
        ),
      ),
    );

  return {
    readPage: Effect.fn('CustomerProfileSourceRead.readPage')(function* readPage(
      input: CustomerProfileSourcePageRequest,
    ) {
      if (input.targets !== undefined) {
        const candidates = yield* readCustomerSourceAssociationCandidates(transaction, scope, {
          issuer: input.issuer,
          mappingRevision: input.mappingRevision,
          namespace: input.namespace,
          recordType: input.recordType,
          route: input.route,
          targets: input.targets,
        });
        const items = yield* Effect.forEach(candidates, (item) => projectPageItem(item, false), { concurrency: 1 });
        if (items.length === 0) {
          yield* requireModuleOperation(requirements.privacy).pipe(Effect.mapError(unavailable));
        }
        return { count: items.length, items };
      }
      const { includeSourceAddresses, ...sourceInput } = input;
      const [row] = yield* transaction
        .invoke(sourcePageRoutine, [scope.principalId, sourceInput])
        .pipe(Effect.mapError(unavailable));
      if (row?.outcome === 'SOURCE_AUTHORITY_DENIED') {
        return yield* new ReadPermissionDenied({
          code: 'read_permission_denied',
          reason: routeNotAuthorized,
        });
      }
      if (row?.outcome !== 'AVAILABLE') {
        return yield* unavailable();
      }
      const page = yield* Schema.decodeUnknownEffect(CustomerProfileSourcePageResponseSchema, {
        onExcessProperty: 'error',
      })(row.result).pipe(Effect.mapError(unavailable));
      const sourceSync = page.items.length > 0 && (yield* sourceSyncSelected);
      if (sourceSync) {
        return { ...page, items: yield* projectSourceSyncPage(page.items, includeSourceAddresses === true) };
      }
      if (
        isNativeCustomerPage(scope) &&
        page.items.length > 1 &&
        includeSourceAddresses !== true &&
        page.items.every((item) => item.profile.subject.kind === 'RETAIL')
      ) {
        const admitted = Arr.getSomes(
          yield* Effect.forEach(page.items, checkStandingRetail, { concurrency: SOURCE_PAGE_ITEM_CONCURRENCY }),
        );
        const current = admitted.length === 0 ? [] : yield* currentPageItems(admitted);
        return { ...page, items: current.map((item) => ({ ...item, icoAuthority: 'PERSONAL' as const })) };
      }
      const items =
        page.items.length === 0
          ? yield* requireModuleOperation(requirements.privacy).pipe(Effect.mapError(unavailable), Effect.as([]))
          : Arr.getSomes(
              yield* Effect.forEach(
                page.items,
                (item) => projectCurrentPageItem(item, includeSourceAddresses === true),
                // Each item's owner proofs are independent remote reads; one item after another a page of 25
                // customers took 10-20 s and pushed GET /admin/customers past the 30 s HTTP budget. Order is kept.
                { concurrency: SOURCE_PAGE_ITEM_CONCURRENCY },
              ),
            );
      return { ...page, items };
    }),
    readParties: Effect.fn('CustomerProfileSourceRead.readParties')(function* readParties(
      input: CustomerProfileSourcePartiesRequest,
    ) {
      const [row] = yield* transaction
        .invoke(sourcePartiesRoutine, [scope.principalId, input])
        .pipe(Effect.mapError(unavailable));
      if (row?.outcome === 'SOURCE_AUTHORITY_DENIED') {
        return yield* new ReadPermissionDenied({
          code: 'read_permission_denied',
          reason: routeNotAuthorized,
        });
      }
      if (row?.outcome !== 'AVAILABLE') {
        return yield* unavailable();
      }
      return yield* Schema.decodeUnknownEffect(CustomerProfileSourcePartiesResponseSchema, {
        onExcessProperty: 'error',
      })(row.result).pipe(Effect.mapError(unavailable));
    }),
    readSource: Effect.fn('CustomerProfileSourceRead.read')(function* readSource(input: CustomerProfileSourceRequest) {
      if (input.mode === 'ORG_RECEIPT') {
        return yield* recoverOrganizationReceipt(input);
      }
      const [row] = yield* transaction
        .invoke(sourceReadRoutine, [
          scope.principalId,
          input.mode === 'MINIMAL_RECEIPT' ? { ...input, mode: 'RECEIPT' } : input,
        ])
        .pipe(Effect.mapError(unavailable));
      if (row === undefined) {
        return yield* unavailable();
      }
      if (row.outcome === 'SOURCE_AUTHORITY_DENIED') {
        return yield* new ReadPermissionDenied({
          code: 'read_permission_denied',
          reason: routeNotAuthorized,
        });
      }
      if (row.outcome === 'NOT_FOUND') {
        return yield* new ReadHandlerNotFound({
          code: 'read_handler_not_found',
          reason: 'The source effect is unavailable in the trusted scope',
        });
      }
      if (row.outcome !== 'AVAILABLE') {
        return yield* unavailable();
      }
      const result = yield* Schema.decodeUnknownEffect(storedSourceResponseSchema, {
        onExcessProperty: 'error',
      })(row.result).pipe(Effect.mapError(unavailable));
      if (input.mode === 'MINIMAL_RECEIPT') {
        return yield* recoverMinimalReceipt(result);
      }
      const further = 'furtherResults' in result ? result.furtherResults : undefined;
      const proved = new Set(
        yield* provedInSets(
          [result, ...(further ?? [])].flatMap((stored) =>
            Predicate.isTagged(stored, 'CURRENT') ? [stored.item] : [],
          ),
        ),
      );
      const answer = yield* Match.value(result).pipe(
        Match.tagsExhaustive({
          ABSENT: (value) =>
            requireModuleOperation(requirements.privacy).pipe(Effect.mapError(unavailable), Effect.as(value)),
          CURRENT: (value) => projectAskedItem(value.item, proved),
          PAGE: (value) =>
            (value.items.length === 0
              ? requireModuleOperation(requirements.privacy).pipe(Effect.mapError(unavailable), Effect.as([]))
              : Effect.forEach(value.items, (item) => projectPageItem(item, false), {
                  concurrency: SOURCE_PAGE_ITEM_CONCURRENCY,
                })
            ).pipe(Effect.map((items) => ({ ...value, items }))),
          RECEIPT: Effect.fn('CustomerProfileSourceRead.recover')(function* checkReceipt({
            current,
            receipt,
          }: Extract<StoredSourceResponse, { readonly _tag: 'RECEIPT' }>) {
            if (scope.authMethod === 'system' || readVerifiedGatewayRecovery(scope) !== undefined) {
              yield* checkOriginalRecovery(
                receipt,
                receipt.profileKind === 'RETAIL'
                  ? 'commerce.customer-context.ensure-retail-customer-profile'
                  : 'commerce.customer-context.create-counterparty-purchasing-profile',
              );
            }
            yield* checkItem(current);
            const original = receipt.intent.source;
            const originalPartyReference = receipt.intent.partySourceReference;
            if (
              original === undefined ||
              originalPartyReference === undefined ||
              receipt.result.sourceEffect?.effectId !== original.effectId
            ) {
              return yield* unavailable();
            }
            const currentAdmission = yield* checkItem({
              ...current,
              partySourceReference: originalPartyReference,
              source: original,
            });
            yield* privacyCheck(original, current, SOURCE_RECOVERY_OPERATION);
            return { _tag: 'RECEIPT' as const, current, currentAdmission, receipt };
          }),
        }),
      );
      if (input.mode !== 'CURRENT' || input.furtherRecordIds === undefined) {
        return answer;
      }
      // The request's own record was judged first: it alone can fail the read, as it does without further records.
      if (further?.length !== input.furtherRecordIds.length) {
        return yield* unavailable();
      }
      return { ...answer, furtherResults: yield* projectFurtherResults(further, proved) };
    }),
  };
});

type SourceReadServiceRequirements = CommerceSourceProcessingEligibility | CommerceSourceProfileOwnerProof;
/** The current customer read a membership write repeats in its own transaction, under its own requirements. */
export const membershipCustomerSourceReadServices = (
  transaction: Parameters<ReadServiceFactory<CustomerProfileSourceReadServices>>[0],
  scope: Parameters<ReadServiceFactory<CustomerProfileSourceReadServices>>[1],
  peers: ReadPeers,
) =>
  makeSourceReadServices(membershipSourceReadRequirements, transaction, scope, peers).pipe(
    Effect.map(({ readSource }): CustomerProfileSourceReadServices => ({ readSource })),
  );
export const customerProfileSourceReadServices: ReadServiceFactory<
  CustomerProfileSourceReadServices,
  SourceReadServiceRequirements
> = (transaction, scope) =>
  readPeers.pipe(
    Effect.flatMap((peers) => makeSourceReadServices(sourceReadRequirements, transaction, scope, peers)),
    Effect.map(({ readSource }) => ({ readSource })),
  );
export const customerProfileSourcePageReadServices: ReadServiceFactory<
  CustomerProfileSourcePageReadServices,
  SourceReadServiceRequirements
> = (transaction, scope) =>
  readPeers.pipe(
    Effect.flatMap((peers) => makeSourceReadServices(sourcePageReadRequirements, transaction, scope, peers)),
    Effect.map(({ readPage }) => ({ readPage })),
  );
export const customerProfileSourcePartiesReadServices: ReadServiceFactory<
  CustomerProfileSourcePartiesReadServices,
  SourceReadServiceRequirements
> = (transaction, scope) =>
  readPeers.pipe(
    Effect.flatMap((peers) => makeSourceReadServices(sourcePageReadRequirements, transaction, scope, peers)),
    Effect.map(({ readParties }) => ({ readParties })),
  );
