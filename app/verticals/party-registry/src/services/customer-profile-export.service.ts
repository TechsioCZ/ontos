import { ReadHandlerUnavailable, ReadPermissionDenied, trustedNow } from '@app/core-runtime';
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import {
  readVerifiedGatewayActor,
  readVerifiedGatewayRouteScope,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { CustomerProfileReadResponseSchema } from '@app/commerce-customer-context/api/customer-profile-read';
import type { CustomerProfileReadResponse } from '@app/commerce-customer-context/api/customer-profile-read';
import {
  NativeOrganizationBusinessExportEvidenceSchema,
  NativeOrganizationCustomerFactsSchema,
  SourceProcessingEligibilityRequestSchema,
  SourceProcessingEligibilityResponseSchema,
} from '@app/privacy-contracts/source-processing-eligibility';
import type {
  NativeOrganizationBusinessExportEvidence,
  NativeOrganizationCustomerFacts,
  ProfileExportField,
  SourceProcessingEligibilityRequest,
  SourceProcessingEligibilityResponse,
} from '@app/privacy-contracts/source-processing-eligibility';
import { PrivacyEligibilityEvidenceSchema } from '@app/privacy-contracts/domain/privacy-eligibility-evidence';
import { and, eq, gt, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';
import type {
  CustomerProfileExportRequest,
  CustomerProfileExportResponse,
  CustomerProfileExportRowRequest,
  CustomerProfileExportRowResponse,
} from '../../shared/apis/customer-profile-export.ts';
import {
  CustomerProfileExportAvailableSchema,
  CustomerProfileExportRequestSchema,
} from '../../shared/apis/customer-profile-export.ts';
import {
  CurrentCanonicalOrganizationCustomerRecordFactsSchema,
  OrganizationRecordFactsRequestSchema,
} from '../../shared/apis/organization-record-facts.ts';
import { readOrganizationRecordFacts } from './organization-record-facts.service.ts';
import { counterparties, counterpartyRolePeriods, parties, partyAliases, partyContactPoints } from '../db/schema.ts';
import type { PartyTransaction } from '../db/types.ts';

export const customerExportUnavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'Current customer export authority is unavailable',
    }),
    'cause',
    { value: cause },
  );
/** No current authority covers the export. It is refused, not out of reach: a repeat of the same read cannot cure it. */
export const customerExportDenied = (cause?: unknown) =>
  Object.defineProperty(
    new ReadPermissionDenied({
      code: 'read_permission_denied',
      reason: 'No current authority covers this customer export',
    }),
    'cause',
    { value: cause },
  );
export type CustomerExportFailure = ReadHandlerUnavailable | ReadPermissionDenied;
export interface ExportPartyIdentity {
  readonly counterpartyId: string;
  readonly nativeOrganizationFacts?: NativeOrganizationCustomerFacts;
  readonly partyId: string;
  readonly revision: number;
  readonly partyType: 'PERSON' | 'ORGANIZATION';
}
type Available = typeof CustomerProfileExportAvailableSchema.Type;
type ExportPersonNames = { -readonly [Key in 'firstName' | 'lastName']?: Available[Key] };
export interface CustomerExportPermission {
  readonly fields: readonly ProfileExportField[];
  readonly validUntil: NativeOrganizationBusinessExportEvidence['validUntil'];
}

const assertCurrentDisclosurePermission = Effect.fn('CustomerProfileExport.currentDisclosure')(
  function* currentDisclosure(permission: Pick<CustomerExportPermission, 'validUntil'>) {
    const validUntil = yield* Schema.decodeUnknownEffect(
      CustomerProfileExportAvailableSchema.fields.profileExportValidUntil,
    )(permission.validUntil).pipe(Effect.mapError(customerExportUnavailable));
    const now = yield* trustedNow.pipe(Effect.orDie);
    if (DateTime.toEpochMillis(DateTime.makeUnsafe(validUntil)) <= DateTime.toEpochMillis(now)) {
      return yield* customerExportUnavailable();
    }
    return validUntil;
  },
);

export interface CustomerExportPorts {
  readonly profileCurrent: (input: CustomerProfileExportRowRequest) => Effect.Effect<boolean, CustomerExportFailure>;
  readonly identity: (
    input: CustomerProfileExportRowRequest,
  ) => Effect.Effect<Option.Option<ExportPartyIdentity>, ReadHandlerUnavailable>;
  readonly permitted: (
    identity: ExportPartyIdentity,
  ) => Effect.Effect<CustomerExportPermission | false, CustomerExportFailure>;
  readonly details: (
    input: CustomerProfileExportRowRequest,
    identity: ExportPartyIdentity,
    permission: CustomerExportPermission,
  ) => Effect.Effect<Option.Option<Available>, ReadHandlerUnavailable>;
}

/** No name/contact query runs before fresh Commerce, company CUSTOMER role and native PROFILE_EXPORT decisions. */
export const exportCustomerProfile = Effect.fn('CustomerProfileExport.export')(function* exportProfile(
  input: CustomerProfileExportRowRequest,
  ports: CustomerExportPorts,
): Effect.fn.Return<CustomerProfileExportRowResponse, CustomerExportFailure> {
  if (!(yield* ports.profileCurrent(input))) {
    return { outcome: 'NOT_AVAILABLE' };
  }
  const identity = yield* ports.identity(input);
  if (Option.isNone(identity)) {
    return { outcome: 'NOT_AVAILABLE' };
  }
  const permission = yield* ports.permitted(identity.value);
  if (permission === false) {
    return { outcome: 'NOT_AVAILABLE' };
  }
  if (permission.fields.length === 0) {
    return yield* customerExportUnavailable();
  }
  yield* assertCurrentDisclosurePermission(permission);
  const details = yield* ports.details(input, identity.value, permission);
  const profileExportValidUntil = yield* assertCurrentDisclosurePermission(permission);
  if (Option.isNone(details)) {
    return { outcome: 'NOT_AVAILABLE' };
  }
  if (
    details.value.partyRef.tenantId !== input.profileRef.tenantId ||
    details.value.partyRef.resourceId !== identity.value.partyId ||
    details.value.revision !== identity.value.revision ||
    details.value.partyType !== identity.value.partyType
  ) {
    return yield* customerExportUnavailable();
  }
  return { ...details.value, profileExportValidUntil };
});

type Transaction = Pick<PartyTransaction, 'select'>;
/** Counterparty business identity is tenant-wide; THIS lookup proves the exact selling company, never absence of a seller. */
export const resolveExportParty = Effect.fn('CustomerProfileExport.resolveParty')(function* resolveParty(
  transaction: Transaction,
  scope: OperationalScope,
  input: CustomerProfileExportRowRequest,
): Effect.fn.Return<Option.Option<ExportPartyIdentity>, ReadHandlerUnavailable> {
  const { legalEntityId, tenantId } = scope;
  if (legalEntityId === undefined || input.profileRef.tenantId !== tenantId) {
    return Option.none();
  }
  const subject = input.authorizationSubject;
  if (
    subject.kind !== input.profileRef.kind ||
    (subject.kind === 'RETAIL' &&
      (subject.partyRef.tenantId !== tenantId ||
        subject.sellingLegalEntityRef.tenantId !== tenantId ||
        subject.sellingLegalEntityRef.resourceId !== legalEntityId)) ||
    (subject.kind === 'COUNTERPARTY' &&
      (subject.counterpartyRef.tenantId !== tenantId ||
        subject.sellingLegalEntityRef === undefined ||
        subject.sellingLegalEntityRef.tenantId !== tenantId ||
        subject.sellingLegalEntityRef.resourceId !== legalEntityId))
  ) {
    return Option.none();
  }
  const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie));
  const rows = yield* transaction
    .select({
      counterpartyId: counterparties.counterpartyId,
      partyId: parties.partyId,
      revision: parties.revision,
      partyType: parties.currentType,
    })
    .from(counterparties)
    .innerJoin(parties, and(eq(parties.tenantId, counterparties.tenantId), eq(parties.partyId, counterparties.partyId)))
    .where(
      and(
        eq(counterparties.tenantId, tenantId),
        eq(counterparties.legalEntityId, legalEntityId),
        subject.kind === 'RETAIL'
          ? eq(counterparties.partyId, subject.partyRef.resourceId)
          : eq(counterparties.counterpartyId, subject.counterpartyRef.resourceId),
        isNull(counterparties.archivedAt),
        isNull(parties.archivedAt),
        or(eq(parties.currentType, 'PERSON'), eq(parties.currentType, 'ORGANIZATION')),
        sql`not exists (select 1 from ${partyAliases} where ${partyAliases.tenantId} = ${parties.tenantId} and ${partyAliases.aliasPartyId} = ${parties.partyId})`,
        sql`exists (select 1 from ${counterpartyRolePeriods} where ${counterpartyRolePeriods.tenantId} = ${counterparties.tenantId} and ${counterpartyRolePeriods.legalEntityId} = ${counterparties.legalEntityId} and ${counterpartyRolePeriods.counterpartyId} = ${counterparties.counterpartyId} and ${counterpartyRolePeriods.roleType} = 'CUSTOMER' and ${counterpartyRolePeriods.state} = 'ACTIVE' and ${counterpartyRolePeriods.validFrom} <= ${now} and (${counterpartyRolePeriods.validTo} is null or ${counterpartyRolePeriods.validTo} > ${now}))`,
      ),
    )
    .limit(2)
    .pipe(Effect.mapError(customerExportUnavailable));
  if (rows.length > 1) {
    return yield* customerExportUnavailable();
  }
  const [row] = rows;
  if (row === undefined || (row.partyType !== 'PERSON' && row.partyType !== 'ORGANIZATION')) {
    return Option.none();
  }
  return Option.some({ ...row, partyType: row.partyType });
});

export interface CustomerExportDetailReader {
  readonly personName: () => Effect.Effect<Pick<Available, 'firstName' | 'lastName'>, ReadHandlerUnavailable>;
  readonly organizationName: () => Effect.Effect<Pick<Available, 'businessName'>, ReadHandlerUnavailable>;
  readonly contacts: (
    types: readonly ('EMAIL' | 'PHONE')[],
  ) => Effect.Effect<Available['contacts'], ReadHandlerUnavailable>;
}

/** Authorization is applied before even constructing a PII query; name-only authority never reads contacts. */
export const projectCustomerExportFields = Effect.fn('CustomerProfileExport.fields')(function* fieldsOf(
  identity: ExportPartyIdentity,
  fields: readonly ProfileExportField[],
  reader: CustomerExportDetailReader,
): Effect.fn.Return<Pick<Available, 'firstName' | 'lastName' | 'businessName' | 'contacts'>, ReadHandlerUnavailable> {
  const nameSelected =
    identity.partyType === 'PERSON' ? fields.includes('PERSON_NAME') : fields.includes('ORGANIZATION_NAME');
  const types = [
    ...(fields.includes('EMAIL') ? ['EMAIL' as const] : []),
    ...(fields.includes('PHONE') ? ['PHONE' as const] : []),
  ];
  if (!nameSelected && types.length === 0) {
    return yield* customerExportUnavailable();
  }
  const names = nameSelected
    ? yield* identity.partyType === 'PERSON' ? reader.personName() : reader.organizationName()
    : {};
  const contacts = types.length === 0 ? [] : yield* reader.contacts(types);
  return { ...names, contacts };
});

const nativeOrganizationFactsEquivalent = Schema.toEquivalence(NativeOrganizationCustomerFactsSchema);

/** Publish actual canonical metadata, never a caller's classification or a name read before Privacy authority. */
const nativeOrganizationExportFacts = Effect.fn('CustomerProfileExport.organizationFacts')(function* organizationFacts(
  transaction: Transaction,
  scope: OperationalScope,
  identity: ExportPartyIdentity,
): Effect.fn.Return<Option.Option<NativeOrganizationCustomerFacts>, ReadHandlerUnavailable> {
  if (identity.partyType !== 'ORGANIZATION') {
    return Option.none();
  }
  const request = yield* Schema.decodeUnknownEffect(OrganizationRecordFactsRequestSchema)({
    target: 'COUNTERPARTY_CUSTOMER',
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceType: 'party.registry.counterparty',
      resourceId: identity.counterpartyId,
      tenantId: scope.tenantId,
    },
  }).pipe(Effect.mapError(customerExportUnavailable));
  const facts = yield* readOrganizationRecordFacts(transaction, scope, request).pipe(
    Effect.mapError(customerExportUnavailable),
  );
  if (
    !Schema.is(CurrentCanonicalOrganizationCustomerRecordFactsSchema)(facts) ||
    facts.partyRef.tenantId !== scope.tenantId ||
    facts.partyRef.resourceId !== identity.partyId ||
    facts.partyRevision !== identity.revision ||
    facts.counterpartyRef.tenantId !== scope.tenantId ||
    facts.counterpartyRef.resourceId !== identity.counterpartyId ||
    facts.legalEntityRef.tenantId !== scope.tenantId ||
    facts.legalEntityRef.resourceId !== scope.legalEntityId
  ) {
    return yield* customerExportUnavailable();
  }
  return Option.some(
    yield* Schema.decodeUnknownEffect(NativeOrganizationCustomerFactsSchema)(facts).pipe(
      Effect.mapError(customerExportUnavailable),
    ),
  );
});

const readExportDetails = Effect.fn('CustomerProfileExport.details')(function* details(
  transaction: Transaction,
  scope: OperationalScope,
  input: CustomerProfileExportRowRequest,
  identity: ExportPartyIdentity,
  permission: CustomerExportPermission,
): Effect.fn.Return<Option.Option<Available>, ReadHandlerUnavailable> {
  const current = yield* resolveExportParty(transaction, scope, input);
  if (
    Option.isNone(current) ||
    current.value.partyId !== identity.partyId ||
    current.value.counterpartyId !== identity.counterpartyId ||
    current.value.revision !== identity.revision ||
    current.value.partyType !== identity.partyType
  ) {
    return Option.none();
  }
  if (identity.partyType === 'ORGANIZATION') {
    const facts = yield* nativeOrganizationExportFacts(transaction, scope, current.value);
    if (
      Option.isNone(facts) ||
      identity.nativeOrganizationFacts === undefined ||
      !nativeOrganizationFactsEquivalent(facts.value, identity.nativeOrganizationFacts)
    ) {
      return yield* customerExportUnavailable();
    }
  }
  yield* assertCurrentDisclosurePermission(permission);
  const { fields } = permission;
  const disclosureCurrent = sql`${permission.validUntil}::timestamptz > clock_timestamp()`;
  const currentParty = and(
    disclosureCurrent,
    eq(parties.tenantId, scope.tenantId),
    eq(parties.partyId, identity.partyId),
    eq(parties.revision, identity.revision),
    isNull(parties.archivedAt),
  );
  const projected = yield* projectCustomerExportFields(identity, fields, {
    personName: () =>
      transaction
        .select({ firstName: parties.firstName, lastName: parties.lastName })
        .from(parties)
        .where(currentParty)
        .limit(1)
        .pipe(
          Effect.mapError(customerExportUnavailable),
          Effect.flatMap(([row]) => {
            if (row === undefined) {
              return Effect.fail(customerExportUnavailable());
            }
            const names: ExportPersonNames = {};
            if (row.firstName !== null) {
              names.firstName = row.firstName;
            }
            if (row.lastName !== null) {
              names.lastName = row.lastName;
            }
            return Effect.succeed(names);
          }),
        ),
    organizationName: () =>
      transaction
        .select({ businessName: parties.businessName })
        .from(parties)
        .where(currentParty)
        .limit(1)
        .pipe(
          Effect.mapError(customerExportUnavailable),
          Effect.flatMap(([row]) =>
            row === undefined
              ? Effect.fail(customerExportUnavailable())
              : Effect.succeed(row.businessName === null ? {} : { businessName: row.businessName }),
          ),
        ),
    contacts: Effect.fn('CustomerProfileExport.contacts')(function* contacts(types: readonly ('EMAIL' | 'PHONE')[]) {
      const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie));
      const rows = yield* transaction
        .select({
          type: partyContactPoints.contactPointType,
          usage: partyContactPoints.emailUsage,
          value: partyContactPoints.normalizedValue,
        })
        .from(partyContactPoints)
        .where(
          and(
            disclosureCurrent,
            eq(partyContactPoints.tenantId, scope.tenantId),
            eq(partyContactPoints.partyId, identity.partyId),
            inArray(partyContactPoints.contactPointType, [...types]),
            identity.partyType === 'PERSON'
              ? eq(partyContactPoints.privacyClassification, 'PERSONAL')
              : ne(partyContactPoints.privacyClassification, 'PERSONAL'),
            eq(partyContactPoints.state, 'ACTIVE'),
            eq(partyContactPoints.isCurrent, true),
            lte(partyContactPoints.validFrom, now),
            or(isNull(partyContactPoints.validTo), gt(partyContactPoints.validTo, now)),
          ),
        )
        .orderBy(partyContactPoints.contactPointId)
        .limit(257)
        .pipe(Effect.mapError(customerExportUnavailable));
      return yield* Schema.decodeUnknownEffect(CustomerProfileExportAvailableSchema.fields.contacts)(
        rows.map(({ usage, ...contact }) => (usage === null ? contact : { ...contact, usage })),
      ).pipe(Effect.mapError(customerExportUnavailable));
    }),
  });
  yield* assertCurrentDisclosurePermission(permission);
  return yield* Schema.decodeUnknownEffect(CustomerProfileExportAvailableSchema)({
    outcome: 'AVAILABLE',
    profileExportValidUntil: permission.validUntil,
    partyRef: {
      moduleId: 'party.registry',
      resourceType: 'party.registry.party',
      tenantId: scope.tenantId,
      resourceId: identity.partyId,
    },
    partyType: identity.partyType,
    revision: identity.revision,
    ...projected,
  }).pipe(Effect.mapError(customerExportUnavailable), Effect.map(Option.some));
});

const profileMatches = (
  input: CustomerProfileExportRowRequest,
  response: typeof CustomerProfileReadResponseSchema.Type,
): boolean => {
  if (
    !Schema.is(CustomerProfileReadResponseSchema.members[0])(response) ||
    response.profile.state !== 'ACTIVE' ||
    response.profile.profileRef.tenantId !== input.profileRef.tenantId ||
    response.profile.profileRef.resourceId !== input.profileRef.resourceId ||
    response.profile.kind !== input.profileRef.kind
  ) {
    return false;
  }
  const actual = response.profile.subject;
  const expected = input.authorizationSubject;
  return actual.kind === 'RETAIL' && expected.kind === 'RETAIL'
    ? actual.partyRef.resourceId === expected.partyRef.resourceId &&
        actual.partyRef.tenantId === expected.partyRef.tenantId &&
        actual.sellingLegalEntityRef.resourceId === expected.sellingLegalEntityRef.resourceId &&
        actual.sellingLegalEntityRef.tenantId === expected.sellingLegalEntityRef.tenantId
    : actual.kind === 'COUNTERPARTY' &&
        expected.kind === 'COUNTERPARTY' &&
        actual.counterpartyRef.resourceId === expected.counterpartyRef.resourceId &&
        actual.counterpartyRef.tenantId === expected.counterpartyRef.tenantId;
};

export interface NativeCustomerExportUse {
  readonly identity: ExportPartyIdentity;
  readonly legalEntityId: string;
  readonly originalIntegrationPrincipalId: string;
  readonly tenantId: string;
}

const nativeOrganizationExportMatches = (
  evidence: NativeOrganizationBusinessExportEvidence,
  use: NativeCustomerExportUse,
): boolean =>
  use.identity.partyType === 'ORGANIZATION' &&
  evidence.tenantId === use.tenantId &&
  evidence.legalEntityId === use.legalEntityId &&
  evidence.partyRef.tenantId === use.tenantId &&
  evidence.partyRef.resourceId === use.identity.partyId &&
  evidence.partyRevision === use.identity.revision &&
  evidence.counterpartyRef.tenantId === use.tenantId &&
  evidence.counterpartyRef.resourceId === use.identity.counterpartyId &&
  evidence.originalIntegrationPrincipalId === use.originalIntegrationPrincipalId;

/** Missing authority is refused and unknown authority is unavailable. Corporate name authority is not a personal-data or SOURCE_SYNC permit. */
export const nativeProfileExportPermission = (
  decision: SourceProcessingEligibilityResponse,
  use: NativeCustomerExportUse,
): Effect.Effect<CustomerExportPermission | false, CustomerExportFailure> => {
  if (decision.outcome === 'DENIED') {
    return decision.reason === 'AUTHORITY_NOT_CURRENT' ? Effect.fail(customerExportDenied()) : Effect.succeed(false);
  }
  const { profileExportFields: fields } = decision;
  if (fields === undefined || fields.length === 0) {
    return Effect.fail(customerExportUnavailable());
  }
  const { evidence } = decision;
  if (Schema.is(NativeOrganizationBusinessExportEvidenceSchema)(evidence)) {
    const matches =
      nativeOrganizationExportMatches(evidence, use) && fields.length === 1 && fields[0] === 'ORGANIZATION_NAME';
    return matches
      ? Effect.succeed({ fields, validUntil: evidence.validUntil })
      : Effect.fail(customerExportUnavailable());
  }
  if (
    use.identity.partyType !== 'PERSON' ||
    !Schema.is(PrivacyEligibilityEvidenceSchema)(evidence) ||
    evidence.outcome !== 'ALLOWED' ||
    evidence.evaluatedScope.operation !== 'PROFILE_EXPORT' ||
    evidence.evaluatedScope.subjectRef.tenantId !== use.tenantId ||
    !Schema.is(CustomerProfileExportAvailableSchema.fields.profileExportValidUntil)(decision.profileExportValidUntil) ||
    fields.includes('ORGANIZATION_NAME')
  ) {
    return Effect.fail(customerExportUnavailable());
  }
  return Effect.succeed({ fields, validUntil: decision.profileExportValidUntil });
};

const resolveNativeExportParty = Effect.fn('CustomerProfileExport.nativeIdentity')(function* nativeIdentity(
  transaction: Transaction,
  scope: OperationalScope,
  input: CustomerProfileExportRowRequest,
): Effect.fn.Return<Option.Option<ExportPartyIdentity>, ReadHandlerUnavailable> {
  const identity = yield* resolveExportParty(transaction, scope, input);
  if (Option.isNone(identity)) {
    return identity;
  }
  const facts = yield* nativeOrganizationExportFacts(transaction, scope, identity.value);
  return Option.isNone(facts) ? identity : Option.some({ ...identity.value, nativeOrganizationFacts: facts.value });
});

export type CustomerExportLocalServices = Pick<CustomerExportPorts, 'identity' | 'details'>;

/** Only Core's current owner transaction is captured; no transaction handle reaches the run function. */
export const customerExportReadServices: ReadServiceFactory<CustomerExportLocalServices> = (transaction, scope) =>
  Effect.succeed({
    identity: (input) => resolveNativeExportParty(transaction, scope, input),
    details: (input, identity, permission) => readExportDetails(transaction, scope, input, identity, permission),
  });

export interface CustomerExportEvidencePorts {
  readonly profile: (
    input: CustomerProfileExportRowRequest,
  ) => Effect.Effect<Option.Option<CustomerProfileReadResponse>, CustomerExportFailure>;
  readonly privacy: (
    input: SourceProcessingEligibilityRequest,
  ) => Effect.Effect<SourceProcessingEligibilityResponse, CustomerExportFailure>;
}

/** Remote ports are declared SDK calls; local ports open independent, budgeted owner transactions. */
export const nativeCustomerExportPorts = Effect.fn('CustomerProfileExport.ports')(function* ports(
  scope: OperationalScope,
  local: CustomerExportLocalServices,
  evidence: CustomerExportEvidencePorts,
): Effect.fn.Return<CustomerExportPorts, ReadHandlerUnavailable> {
  const route = readVerifiedGatewayRouteScope(scope);
  if (
    scope.authMethod !== 'system' ||
    scope.legalEntityId === undefined ||
    route?.routeKey !== 'adminCustomerExport' ||
    route.tenantId !== scope.tenantId ||
    route.principalId !== scope.principalId ||
    readVerifiedGatewayActor(scope)?.appId !== 'commerce-customer-context' ||
    route.nativeReadReceiver?.originalWorkloadKey !== 'integration.symmy-customer-export' ||
    route.nativeReadReceiver.workloadKey !== 'party.registry.customer-export' ||
    route.legalEntityId !== scope.legalEntityId ||
    route.nativeReadReceiver.enrollmentLegalEntityId !== scope.legalEntityId ||
    route.nativeReadReceiver.originalPrincipalId === scope.principalId ||
    route.operations.length !== 1 ||
    route.operations[0]?.entrypointKey !== 'party.registry.api.customer-profile-export' ||
    route.operations[0]?.schemaVersion !== '1'
  ) {
    return yield* customerExportUnavailable();
  }
  const { legalEntityId } = scope;
  const { originalPrincipalId: originalIntegrationPrincipalId } = route.nativeReadReceiver;
  return {
    ...local,
    profileCurrent: Effect.fn('CustomerProfileExport.profileCurrent')(function* profileCurrent(
      input: CustomerProfileExportRowRequest,
    ) {
      const result = yield* evidence.profile(input);
      return Option.isSome(result) && profileMatches(input, result.value);
    }),
    permitted: Effect.fn('CustomerProfileExport.permitted')(function* permitted(identity: ExportPartyIdentity) {
      const nativeFacts = identity.nativeOrganizationFacts;
      if (identity.partyType === 'ORGANIZATION' && nativeFacts === undefined) {
        return yield* customerExportUnavailable();
      }
      const request = {
        consumerModuleId: 'party.registry',
        operation: 'PROFILE_EXPORT',
        source: null,
        target: { kind: 'PARTY', resourceId: identity.partyId },
      };
      const payload = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)(
        nativeFacts === undefined ? request : { ...request, nativeOrganizationFacts: nativeFacts },
      ).pipe(Effect.mapError(customerExportUnavailable));
      const response = yield* evidence.privacy(payload);
      const decision = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityResponseSchema)(response).pipe(
        Effect.mapError(customerExportUnavailable),
      );
      return yield* nativeProfileExportPermission(decision, {
        identity,
        legalEntityId,
        originalIntegrationPrincipalId,
        tenantId: scope.tenantId,
      });
    }),
  };
});

/** A bounded native domain batch retains every decision's exact request and never hides failed evidence. */
export const exportCustomerProfiles = Effect.fn('CustomerProfileExport.batch')(function* exportProfiles(
  input: CustomerProfileExportRequest,
  scope: Pick<OperationalScope, 'tenantId' | 'legalEntityId'>,
  ports: CustomerExportPorts,
): Effect.fn.Return<CustomerProfileExportResponse, CustomerExportFailure> {
  const batch = yield* Schema.decodeUnknownEffect(CustomerProfileExportRequestSchema)(input).pipe(
    Effect.mapError(customerExportUnavailable),
  );
  for (const { profileRef, authorizationSubject } of batch.profiles) {
    const seller = authorizationSubject.sellingLegalEntityRef;
    const subjectRef =
      authorizationSubject.kind === 'RETAIL' ? authorizationSubject.partyRef : authorizationSubject.counterpartyRef;
    if (
      scope.legalEntityId === undefined ||
      profileRef.tenantId !== scope.tenantId ||
      profileRef.kind !== authorizationSubject.kind ||
      subjectRef.tenantId !== scope.tenantId ||
      seller?.tenantId !== scope.tenantId ||
      seller.resourceId !== scope.legalEntityId
    ) {
      return yield* customerExportUnavailable();
    }
  }
  const profiles = yield* Effect.forEach(
    batch.profiles,
    (request) => exportCustomerProfile(request, ports).pipe(Effect.map((result) => ({ request, result }))),
    { concurrency: 1 },
  );
  // Later rows can outlive an earlier row's native permission. Never release a stale positive in the batch.
  yield* Effect.forEach(
    profiles,
    ({ result }) =>
      result.outcome === 'AVAILABLE'
        ? assertCurrentDisclosurePermission({ validUntil: result.profileExportValidUntil }).pipe(Effect.asVoid)
        : Effect.void,
    { concurrency: 1, discard: true },
  );
  return { profiles };
});
