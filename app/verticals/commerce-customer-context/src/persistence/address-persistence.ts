import { defineScopedRoutine, ReadHandlerNotFound, ReadHandlerUnavailable } from '@app/core-runtime';
import type {
  OperationalScope,
  ScopedRoutineDefinition,
  ScopedRoutineInputValues,
  ScopedRoutineInvocationError,
  ScopedRoutineParameter,
} from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';
import { ProfileReconciliationActionRejected } from '../../shared/actions/open-profile-reconciliation.ts';
import type { EndReconciliationAddressFactsServices } from '../actions/end-reconciliation-address-facts.action.ts';
import type { RecordAddressBookReconciliationDecisionServices } from '../actions/record-address-book-reconciliation-decision.action.ts';

import type {
  SavedAddressDefaultsRequest,
  SavedAddressDefaultsResponse,
} from '../../shared/apis/saved-address-defaults.ts';
import type {
  ProfileReconciliationOwnerVerification,
  ProfileReconciliationOwnerVerificationRequest,
} from '../../shared/actions/resolve-profile-reconciliation.ts';
import { OutboxPayloadSchema as SavedAddressRemovedPayloadSchema } from '../../shared/outbox/commerce-customer-context-saved-address-removed-v1.ts';
import type { SavedAddressDetailRequest, SavedAddressDetailResponse } from '../../shared/apis/saved-address-detail.ts';
import type { SavedAddressListRequest, SavedAddressListResponse } from '../../shared/apis/saved-address-list.ts';
import type {
  AddSavedAddressPayload,
  AddSavedAddressResultSchema,
  ClearAddressDefaultPayload,
  ClearAddressDefaultResultSchema,
  RemoveSavedAddressPayload,
  RemoveSavedAddressResultSchema,
  SetAddressDefaultPayload,
  SetAddressDefaultResultSchema,
  UpdateSavedAddressPayload,
  UpdateSavedAddressResultSchema,
} from '../../shared/domain/address-actions.ts';
import { SavedAddressPurposeSchema } from '../../shared/domain/address-book.ts';
import type {
  AddressBookProfile,
  PostalAddress,
  SavedAddress,
  SavedAddressDefaults,
  SavedAddressOrigin,
} from '../../shared/domain/address-book.ts';
import { AddressBookUnavailable } from '../../shared/domain/address-errors.ts';
import type { AddressBookDomainErrorSchema } from '../../shared/domain/address-errors.ts';
import { found, notFound } from '../../shared/domain/address-resolution.ts';
import type {
  AddressDefaultLookup,
  AddressLookup,
  InvoiceRecipientPorts,
  ResolvedSavedPostalAddress,
} from '../../shared/domain/address-resolution.ts';
import type { DeliveryDestinationPorts } from '../../shared/domain/destination-resolution.ts';
import type {
  ProfileReconciliationOwnerEvidenceVerifier,
  ProfileReconciliationOwnerVerificationContext,
} from '../profile-reconciliation-owner-verifier.ts';
import { ProfileReconciliationOwnerVerificationFailure } from '../profile-reconciliation-owner-verifier-error.ts';
import type { SavedAddressStaffFacts } from './saved-address-staff-search.ts';

export const AddressRowSchema = Schema.Struct({
  address_line_1: Schema.OptionFromNullOr(Schema.String),
  address_line_2: Schema.OptionFromNullOr(Schema.String),
  administrative_area: Schema.OptionFromNullOr(Schema.String),
  city: Schema.OptionFromNullOr(Schema.String),
  cleared_purposes: Schema.Array(SavedAddressPurposeSchema),
  country_code: Schema.OptionFromNullOr(Schema.String),
  label: Schema.OptionFromNullOr(Schema.String),
  lifecycle: Schema.OptionFromNullOr(Schema.Literals(['ACTIVE', 'REMOVED'])),
  organization_name: Schema.OptionFromNullOr(Schema.String),
  outcome: Schema.Literals([
    'ADDED',
    'ALREADY_REMOVED',
    'FOUND',
    'INVALID',
    'NOT_FOUND',
    'PROFILE_NOT_FOUND',
    'RECONCILIATION_REQUIRED',
    'REMOVED',
    'REUSED',
    'REVISION_CONFLICT',
    'SOURCE_TRANSITION_REQUIRED',
    'SUBJECT_MISMATCH',
    'UNCHANGED',
    'UPDATED',
  ]),
  party_contact_point_resource_id: Schema.OptionFromNullOr(Schema.String),
  party_contact_point_revision: Schema.OptionFromNullOr(Schema.Int),
  party_resource_id: Schema.OptionFromNullOr(Schema.String),
  phone_number: Schema.OptionFromNullOr(Schema.String),
  postal_code: Schema.OptionFromNullOr(Schema.String),
  purposes: Schema.Array(SavedAddressPurposeSchema),
  recipient_name: Schema.OptionFromNullOr(Schema.String),
  revision: Schema.Int,
  saved_address_id: Schema.OptionFromNullOr(Schema.String),
  source_kind: Schema.OptionFromNullOr(Schema.Literals(['COMMERCE_ONLY', 'PARTY_BACKED'])),
});
type AddressRow = typeof AddressRowSchema.Type;

export const AddressDefaultsRowSchema = Schema.Struct({
  billing_saved_address_id: Schema.OptionFromNullOr(Schema.String),
  cleared_saved_address_id: Schema.OptionFromNullOr(Schema.String),
  delivery_saved_address_id: Schema.OptionFromNullOr(Schema.String),
  outcome: Schema.Literals([
    'ALREADY_CLEAR',
    'CLEARED',
    'INVALID',
    'NOT_FOUND',
    'PROFILE_NOT_FOUND',
    'PRESENT',
    'REVISION_CONFLICT',
    'SET',
    'SUBJECT_MISMATCH',
    'UNCHANGED',
  ]),
  revision: Schema.Int,
});
type AddressDefaultsRow = typeof AddressDefaultsRowSchema.Type;
type AddressDomainError = typeof AddressBookDomainErrorSchema.Type;
type AddSavedAddressResult = typeof AddSavedAddressResultSchema.Type;
type ClearAddressDefaultResult = typeof ClearAddressDefaultResultSchema.Type;

const AddressReconciliationRowSchema = Schema.Struct({
  after_facts_sha256: Schema.optional(Schema.OptionFromNullOr(Schema.String)),
  before_facts_sha256: Schema.optional(Schema.OptionFromNullOr(Schema.String)),
  correlation_ref: Schema.OptionFromNullOr(Schema.String),
  evidence_ref: Schema.OptionFromNullOr(Schema.String),
  outcome: Schema.Literals(['CONFLICT', 'NOT_FOUND', 'OWNER_UNAVAILABLE', 'VERIFIED']),
  postcondition_sha256: Schema.optional(Schema.OptionFromNullOr(Schema.String)),
  receipt_id: Schema.optional(Schema.OptionFromNullOr(Schema.String)),
  status: Schema.OptionFromNullOr(Schema.Literals(['NOT_APPLICABLE', 'RESOLVED'])),
});

/** Minimum owner-local capability accepted from Core's scoped transaction. */
export interface CustomerContextAddressRoutineInvoker {
  readonly invoke: <
    RowSchema extends Schema.ConstraintDecoder<object>,
    const Parameters extends readonly ScopedRoutineParameter[],
  >(
    routine: ScopedRoutineDefinition<RowSchema, Parameters>,
    values: ScopedRoutineInputValues<Parameters>,
  ) => Effect.Effect<readonly RowSchema['Type'][], ScopedRoutineInvocationError>;
}

const ownerModuleKey = 'commerce.customer-context';
const addressBookReconciliationPolicyVersion = 'address-book-reconciliation.v2';
const profileAnotherTenantReason = 'The profile belongs to another Tenant';
const scopeMismatchDependency = 'commerce.customer-context.persistence:scope-mismatch';

const profileParameters = [
  { source: 'tenantId', type: 'uuid' },
  { source: 'legalEntityId', type: 'uuid' },
  { source: 'input', type: 'text' },
  { source: 'input', type: 'text' },
  { nullable: true, source: 'input', type: 'text' },
] as const;

const listSavedAddressesRoutine = defineScopedRoutine({
  name: 'list_saved_addresses',
  ownerModuleKey,
  parameters: profileParameters,
  resultSchema: AddressRowSchema,
  routineKey: 'address-book.list',
  schema: 'commerce_customer_context',
});

const readSavedAddressRoutine = defineScopedRoutine({
  name: 'read_saved_address',
  ownerModuleKey,
  parameters: [...profileParameters, { source: 'input', type: 'text' }] as const,
  resultSchema: AddressRowSchema,
  routineKey: 'address-book.read',
  schema: 'commerce_customer_context',
});

const readAddressDefaultsRoutine = defineScopedRoutine({
  name: 'read_address_defaults',
  ownerModuleKey,
  parameters: profileParameters,
  resultSchema: AddressDefaultsRowSchema,
  routineKey: 'address-book.defaults.read',
  schema: 'commerce_customer_context',
});

const addSavedAddressRoutine = defineScopedRoutine({
  name: 'add_saved_address',
  ownerModuleKey,
  parameters: [
    ...profileParameters,
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'text[]' },
    { nullable: true, source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'integer' },
    { nullable: true, source: 'input', type: 'jsonb' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { nullable: true, source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
  ] as const,
  resultSchema: AddressRowSchema,
  routineKey: 'address-book.add',
  schema: 'commerce_customer_context',
});

const updateSavedAddressRoutine = defineScopedRoutine({
  name: 'update_saved_address',
  ownerModuleKey,
  parameters: [
    ...profileParameters,
    { source: 'input', type: 'text' },
    { source: 'input', type: 'integer' },
    { source: 'input', type: 'boolean' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'boolean' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'boolean' },
    { nullable: true, source: 'input', type: 'text[]' },
    { nullable: true, source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'integer' },
    { nullable: true, source: 'input', type: 'jsonb' },
    { source: 'input', type: 'boolean' },
    { nullable: true, source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'boolean' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'boolean' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'boolean' },
    { nullable: true, source: 'input', type: 'text' },
  ] as const,
  resultSchema: AddressRowSchema,
  routineKey: 'address-book.update',
  schema: 'commerce_customer_context',
});

const removeSavedAddressRoutine = defineScopedRoutine({
  name: 'remove_saved_address',
  ownerModuleKey,
  parameters: [
    ...profileParameters,
    { source: 'input', type: 'text' },
    { source: 'input', type: 'integer' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ] as const,
  resultSchema: AddressRowSchema,
  routineKey: 'address-book.remove',
  schema: 'commerce_customer_context',
});

const changeAddressDefaultRoutine = defineScopedRoutine({
  name: 'change_address_default',
  ownerModuleKey,
  parameters: [
    ...profileParameters,
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { source: 'input', type: 'integer' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ] as const,
  resultSchema: AddressDefaultsRowSchema,
  routineKey: 'address-book.defaults.change',
  schema: 'commerce_customer_context',
});

const endReconciliationAddressFactsRoutine = defineScopedRoutine({
  name: 'end_reconciliation_address_facts',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'integer' },
    { source: 'input', type: 'bigint' },
    { source: 'input', type: 'jsonb' },
    { source: 'input', type: 'jsonb' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ] as const,
  resultSchema: Schema.Struct({ outcome: Schema.String, payload: Schema.Unknown }),
  routineKey: 'address-book.reconciliation.facts-end',
  schema: 'commerce_customer_context',
});

const recordAddressBookReconciliationReceiptRoutine = defineScopedRoutine({
  name: 'record_address_book_reconciliation_receipt',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'integer' },
    { source: 'input', type: 'bigint' },
    { source: 'input', type: 'timestamptz' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ] as const,
  resultSchema: AddressReconciliationRowSchema,
  routineKey: 'address-book.reconciliation.receipt-record',
  schema: 'commerce_customer_context',
});

const verifyAddressBookReconciliationRoutine = defineScopedRoutine({
  name: 'verify_address_book_reconciliation',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'integer' },
    { source: 'input', type: 'bigint' },
    { source: 'input', type: 'timestamptz' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
  ] as const,
  resultSchema: AddressReconciliationRowSchema,
  routineKey: 'address-book.reconciliation.verify',
  schema: 'commerce_customer_context',
});

const unavailable = (failure: ScopedRoutineInvocationError | string) =>
  new AddressBookUnavailable({
    code: 'address_book_unavailable',
    dependency: Schema.is(Schema.String)(failure)
      ? failure
      : `commerce.customer-context.persistence:${failure.routineKey}`,
    retryable: true,
  });

const invalid = (reason: string): typeof AddressBookDomainErrorSchema.Type => ({
  _tag: 'SavedAddressInvalid',
  code: 'saved_address_invalid',
  reason,
});
const conflict = (reason: string): typeof AddressBookDomainErrorSchema.Type => ({
  _tag: 'SavedAddressConflict',
  code: 'saved_address_conflict',
  reason,
});
const notFoundError = (reason: string): typeof AddressBookDomainErrorSchema.Type => ({
  _tag: 'SavedAddressNotFound',
  code: 'saved_address_not_found',
  reason,
});
const reconciliationRequired = (reason: string): AddressDomainError => ({
  _tag: 'SavedAddressReconciliationRequired',
  code: 'saved_address_reconciliation_required',
  reason,
});
const sourceTransitionRequired = (reason: string): AddressDomainError => ({
  _tag: 'SavedAddressSourceTransitionRequired',
  code: 'saved_address_source_transition_required',
  reason,
});

const profileValues = (profile: AddressBookProfile) =>
  [
    profile.profileRef.resourceId,
    profile.kind,
    profile.kind === 'COUNTERPARTY' ? profile.counterpartyRef.resourceId : null,
  ] as const;

/**
 * A stored address line carries no surrounding whitespace and an empty one is none, as its CHECK constraints require.
 * A client's address book often pads its lines; sent as they are, they broke a constraint and the write answered
 * "unavailable" on every retry. A required line that is only whitespace stays empty: the routine refuses it as invalid.
 */
const storedPostalAddress = (address: PostalAddress): PostalAddress => {
  const stored = {
    addressLine1: address.addressLine1.trim(),
    city: address.city.trim(),
    countryCode: address.countryCode,
    postalCode: address.postalCode.trim(),
  };
  const addressLine2 = address.addressLine2?.trim() ?? '';
  if (addressLine2 !== '') {
    Object.assign(stored, { addressLine2 });
  }
  const region = address.region?.trim() ?? '';
  if (region !== '') {
    Object.assign(stored, { region });
  }
  return stored;
};

const postalJson = (origin: SavedAddressOrigin | undefined): PostalAddress | null =>
  origin?.kind === 'COMMERCE_ONLY' && origin.postalAddress !== undefined
    ? storedPostalAddress(origin.postalAddress)
    : null;

const sourceFields = (origin: SavedAddressOrigin | undefined) => ({
  contactPointResourceId: origin?.kind === 'PARTY_BACKED' ? origin.contactPointRef.resourceId : null,
  contactPointRevision: origin?.kind === 'PARTY_BACKED' ? origin.sourceRevision : null,
  partyResourceId: origin?.kind === 'PARTY_BACKED' ? origin.partyRef.resourceId : null,
  postalAddress: postalJson(origin),
  sourceKind: origin?.kind ?? null,
});

const resourceRef = (tenantId: string, resourceId: string) => ({
  moduleId: 'commerce.customer-context' as const,
  resourceId,
  resourceType: 'commerce.customer-context.saved-address' as const,
  tenantId,
});

const partyBackedOriginFromRow = (tenantId: string, row: AddressRow): SavedAddressOrigin | undefined => {
  const source = Option.all({
    contactPointResourceId: row.party_contact_point_resource_id,
    partyResourceId: row.party_resource_id,
    sourceRevision: row.party_contact_point_revision,
  });
  if (Option.isNone(source)) {
    return undefined;
  }
  return {
    contactPointRef: {
      moduleId: 'party.registry',
      resourceId: source.value.contactPointResourceId,
      resourceType: 'party.registry.party-contact-point',
      tenantId,
    },
    kind: 'PARTY_BACKED',
    partyRef: {
      moduleId: 'party.registry',
      resourceId: source.value.partyResourceId,
      resourceType: 'party.registry.party',
      tenantId,
    },
    sourceRevision: source.value.sourceRevision,
  };
};

const commerceOnlyOriginFromRow = (row: AddressRow): SavedAddressOrigin | undefined => {
  const postalAddress = Option.all({
    addressLine1: row.address_line_1,
    city: row.city,
    countryCode: row.country_code,
    postalCode: row.postal_code,
  });
  if (Option.isNone(postalAddress)) {
    return undefined;
  }
  if (Option.isSome(row.address_line_2)) {
    return {
      kind: 'COMMERCE_ONLY',
      postalAddress: Option.isNone(row.administrative_area)
        ? { ...postalAddress.value, addressLine2: row.address_line_2.value }
        : {
            ...postalAddress.value,
            addressLine2: row.address_line_2.value,
            region: row.administrative_area.value,
          },
    };
  }
  if (Option.isSome(row.administrative_area)) {
    return {
      kind: 'COMMERCE_ONLY',
      postalAddress: { ...postalAddress.value, region: row.administrative_area.value },
    };
  }
  return {
    kind: 'COMMERCE_ONLY',
    postalAddress: postalAddress.value,
  };
};

const originFromRow = (tenantId: string, row: AddressRow): SavedAddressOrigin | undefined => {
  if (Option.contains(row.source_kind, 'PARTY_BACKED')) {
    return partyBackedOriginFromRow(tenantId, row);
  }
  if (Option.contains(row.source_kind, 'COMMERCE_ONLY')) {
    return commerceOnlyOriginFromRow(row);
  }
  return undefined;
};

const addressFromRow = (
  profile: AddressBookProfile,
  row: AddressRow,
): Effect.Effect<SavedAddress, AddressBookUnavailable> => {
  const origin = originFromRow(profile.profileRef.tenantId, row);
  if (
    origin === undefined ||
    Option.isNone(row.saved_address_id) ||
    Option.isNone(row.lifecycle) ||
    row.revision < 1 ||
    row.purposes.length === 0
  ) {
    return Effect.fail(unavailable('commerce.customer-context.persistence:invalid-address-row'));
  }
  const address = {
    lifecycle: row.lifecycle.value,
    origin,
    profile,
    purposes: row.purposes,
    revision: row.revision,
    savedAddressRef: resourceRef(profile.profileRef.tenantId, row.saved_address_id.value),
  };
  if (Option.isSome(row.label)) {
    Object.assign(address, { label: row.label.value });
  }
  if (Option.isSome(row.recipient_name)) {
    Object.assign(address, { recipientName: row.recipient_name.value });
  }
  if (Option.isSome(row.organization_name)) {
    Object.assign(address, { companyName: row.organization_name.value });
  }
  if (Option.isSome(row.phone_number)) {
    Object.assign(address, { phone: row.phone_number.value });
  }
  return Effect.succeed(address);
};

const addressFailureFromRow = (row: AddressRow | undefined): AddressDomainError => {
  // oxlint-disable-next-line effect-native/prefer-match-over-tag-switch, typescript/switch-exhaustiveness-check -- This shared routine row intentionally maps successful, unrelated, and missing outcomes through the existing unavailable default.
  switch (row?.outcome) {
    case 'REVISION_CONFLICT': {
      return conflict(`The Saved Address changed concurrently at revision ${row.revision}`);
    }
    case 'INVALID': {
      return invalid('The Saved Address command is invalid for its current state');
    }
    case 'NOT_FOUND':
    case 'PROFILE_NOT_FOUND': {
      return notFoundError('The Saved Address was not found in the verified profile');
    }
    case 'SUBJECT_MISMATCH': {
      return notFoundError('The Saved Address was not found in the authorized subject');
    }
    case 'RECONCILIATION_REQUIRED': {
      return reconciliationRequired('An equivalent Saved Address requires explicit reconciliation');
    }
    case 'SOURCE_TRANSITION_REQUIRED': {
      return sourceTransitionRequired('Changing Saved Address source ownership requires an explicit transition');
    }
    default: {
      return unavailable('commerce.customer-context.persistence:missing-outcome');
    }
  }
};

const mapAddressFailure = (row: AddressRow | undefined): Effect.Effect<never, AddressDomainError> =>
  Effect.fail(addressFailureFromRow(row));

/**
 * What an address Action does with a Saved Address its own routine changed, in the same transaction: the facts the
 * routine returned, so the address's staff search entry is written from exactly what was committed.
 */
export type SavedAddressWritten = (facts: SavedAddressStaffFacts) => Effect.Effect<void, AddressBookUnavailable>;

const noStaffWrite: SavedAddressWritten = () => Effect.void;

/** The staff facts of a Saved Address a write routine changed (not one it replayed) in the selected Legal Entity. */
const changedAddressFacts = (
  row: AddressRow,
  legalEntityId: string | undefined,
): Option.Option<SavedAddressStaffFacts> =>
  legalEntityId === undefined
    ? Option.none()
    : Option.map(Option.all([row.saved_address_id, row.lifecycle]), ([savedAddressId, lifecycle]) => ({
        address_line_1: row.address_line_1,
        city: row.city,
        country_code: row.country_code,
        label: row.label,
        legal_entity_id: legalEntityId,
        lifecycle,
        postal_code: row.postal_code,
        revision: row.revision,
        saved_address_id: savedAddressId,
      }));

const announceWrite = (written: SavedAddressWritten, row: AddressRow, legalEntityId: string | undefined) =>
  Option.match(changedAddressFacts(row, legalEntityId), { onNone: () => Effect.void, onSome: written });

export interface AddressPersistenceAttribution {
  readonly actionInvocationId: string;
  readonly principalId: string;
}

const addedAddressFromRow = (
  profile: AddressBookProfile,
  row: AddressRow,
  outcome: 'ADDED' | 'REUSED',
): Effect.Effect<AddSavedAddressResult, AddressBookUnavailable> =>
  addressFromRow(profile, row).pipe(
    Effect.map((address) =>
      outcome === 'ADDED' ? { address, outcome: 'ADDED' as const } : { address, outcome: 'REUSED' as const },
    ),
  );

export const addSavedAddress = (
  transaction: CustomerContextAddressRoutineInvoker,
  payload: AddSavedAddressPayload,
  attribution: AddressPersistenceAttribution,
  written: SavedAddressWritten = noStaffWrite,
  legalEntityId?: string,
) => {
  const source = sourceFields(payload.origin);
  return transaction
    .invoke(addSavedAddressRoutine, [
      ...profileValues(payload.profile),
      source.sourceKind ?? payload.origin.kind,
      payload.label ?? null,
      payload.purposes,
      source.partyResourceId,
      source.contactPointResourceId,
      source.contactPointRevision,
      source.postalAddress,
      payload.reason,
      attribution.principalId,
      attribution.actionInvocationId,
      payload.recipientName ?? null,
      payload.companyName ?? null,
      payload.phone ?? null,
    ])
    .pipe(
      Effect.mapError(unavailable),
      Effect.flatMap(([row]) => {
        if (row?.outcome === 'ADDED') {
          return announceWrite(written, row, legalEntityId).pipe(
            Effect.andThen(addedAddressFromRow(payload.profile, row, row.outcome)),
          );
        }
        if (row?.outcome === 'REUSED') {
          return addedAddressFromRow(payload.profile, row, row.outcome);
        }
        return mapAddressFailure(row);
      }),
    ) satisfies Effect.Effect<typeof AddSavedAddressResultSchema.Type, typeof AddressBookDomainErrorSchema.Type>;
};

export const updateSavedAddress = (
  transaction: CustomerContextAddressRoutineInvoker,
  payload: UpdateSavedAddressPayload,
  attribution: AddressPersistenceAttribution,
  written: SavedAddressWritten = noStaffWrite,
  legalEntityId?: string,
) => {
  const source = sourceFields(payload.origin);
  return transaction
    .invoke(updateSavedAddressRoutine, [
      ...profileValues(payload.profile),
      payload.savedAddressRef.resourceId,
      payload.expectedRevision,
      payload.label !== undefined,
      payload.label ?? null,
      payload.origin !== undefined,
      source.sourceKind,
      payload.purposes !== undefined,
      payload.purposes ?? null,
      source.partyResourceId,
      source.contactPointResourceId,
      source.contactPointRevision,
      source.postalAddress,
      payload.sourceTransition !== undefined,
      payload.sourceTransition?.fromKind ?? null,
      payload.sourceTransition?.toKind ?? null,
      payload.reason,
      attribution.principalId,
      attribution.actionInvocationId,
      payload.recipient !== undefined,
      payload.recipient?.recipientName ?? null,
      payload.recipient !== undefined,
      payload.recipient?.companyName ?? null,
      payload.recipient !== undefined,
      payload.recipient?.phone ?? null,
    ])
    .pipe(
      Effect.mapError(unavailable),
      Effect.flatMap(([row]) =>
        row?.outcome === 'UPDATED' || row?.outcome === 'UNCHANGED'
          ? (row.outcome === 'UPDATED' ? announceWrite(written, row, legalEntityId) : Effect.void).pipe(
              Effect.andThen(addressFromRow(payload.profile, row)),
              Effect.map((address) =>
                row.outcome === 'UPDATED'
                  ? ({
                      address,
                      clearedDefaults: row.cleared_purposes,
                      outcome: 'UPDATED',
                    } as const)
                  : ({
                      address,
                      clearedDefaults: row.cleared_purposes,
                      outcome: 'UNCHANGED',
                    } as const),
              ),
            )
          : mapAddressFailure(row),
      ),
    ) satisfies Effect.Effect<typeof UpdateSavedAddressResultSchema.Type, typeof AddressBookDomainErrorSchema.Type>;
};

export const removeSavedAddress = (
  transaction: CustomerContextAddressRoutineInvoker,
  payload: RemoveSavedAddressPayload,
  attribution: AddressPersistenceAttribution,
  written: SavedAddressWritten = noStaffWrite,
  legalEntityId?: string,
) =>
  transaction
    .invoke(removeSavedAddressRoutine, [
      ...profileValues(payload.profile),
      payload.savedAddressRef.resourceId,
      payload.expectedRevision,
      payload.reason,
      attribution.principalId,
      attribution.actionInvocationId,
    ])
    .pipe(
      Effect.mapError(unavailable),
      Effect.flatMap(([row]) =>
        row?.outcome === 'REMOVED' || row?.outcome === 'ALREADY_REMOVED'
          ? (row.outcome === 'REMOVED' ? announceWrite(written, row, legalEntityId) : Effect.void).pipe(
              Effect.andThen(addressFromRow(payload.profile, row)),
              Effect.map((address) =>
                row.outcome === 'REMOVED'
                  ? ({
                      address,
                      clearedDefaults: row.cleared_purposes,
                      outcome: 'REMOVED',
                    } as const)
                  : ({
                      address,
                      clearedDefaults: row.cleared_purposes,
                      outcome: 'ALREADY_REMOVED',
                    } as const),
              ),
            )
          : mapAddressFailure(row),
      ),
    ) satisfies Effect.Effect<typeof RemoveSavedAddressResultSchema.Type, typeof AddressBookDomainErrorSchema.Type>;

const defaultsFromRow = (profile: AddressBookProfile, row: AddressDefaultsRow): SavedAddressDefaults => {
  const revisionAndProfile = { profile, revision: row.revision };
  const billing = row.billing_saved_address_id.pipe(
    Option.map((id) => resourceRef(profile.profileRef.tenantId, id)),
    Option.getOrUndefined,
  );
  const delivery = row.delivery_saved_address_id.pipe(
    Option.map((id) => resourceRef(profile.profileRef.tenantId, id)),
    Option.getOrUndefined,
  );
  if (billing === undefined) {
    return delivery === undefined ? revisionAndProfile : { ...revisionAndProfile, delivery };
  }
  return delivery === undefined ? { ...revisionAndProfile, billing } : { ...revisionAndProfile, billing, delivery };
};

const defaultsFailureFromRow = (row: AddressDefaultsRow | undefined): AddressDomainError => {
  // oxlint-disable-next-line effect-native/prefer-match-over-tag-switch, typescript/switch-exhaustiveness-check -- This shared defaults row intentionally maps successful, unrelated, and missing outcomes through the existing unavailable default.
  switch (row?.outcome) {
    case 'REVISION_CONFLICT': {
      return conflict(`The address defaults changed concurrently at revision ${row.revision}`);
    }
    case 'INVALID': {
      return invalid('The Saved Address is not active and eligible for this default');
    }
    case 'NOT_FOUND':
    case 'PROFILE_NOT_FOUND': {
      return notFoundError('The Saved Address or profile was not found');
    }
    case 'SUBJECT_MISMATCH': {
      return notFoundError('The address defaults were not found in the authorized subject');
    }
    default: {
      return unavailable('commerce.customer-context.persistence:missing-default-outcome');
    }
  }
};

const mapDefaultsFailure = (row: AddressDefaultsRow | undefined): Effect.Effect<never, AddressDomainError> =>
  Effect.fail(defaultsFailureFromRow(row));

export const setAddressDefault = (
  transaction: CustomerContextAddressRoutineInvoker,
  payload: SetAddressDefaultPayload,
  purpose: 'BILLING' | 'DELIVERY',
  attribution: AddressPersistenceAttribution,
) =>
  transaction
    .invoke(changeAddressDefaultRoutine, [
      ...profileValues(payload.profile),
      'SET',
      purpose,
      payload.savedAddressRef.resourceId,
      payload.expectedDefaultsRevision,
      payload.reason,
      attribution.principalId,
      attribution.actionInvocationId,
    ])
    .pipe(
      Effect.mapError(unavailable),
      Effect.flatMap(([row]) =>
        row?.outcome === 'SET' || row?.outcome === 'UNCHANGED'
          ? Effect.succeed({
              defaults: defaultsFromRow(payload.profile, row),
              outcome: row.outcome,
            })
          : mapDefaultsFailure(row),
      ),
    ) satisfies Effect.Effect<typeof SetAddressDefaultResultSchema.Type, typeof AddressBookDomainErrorSchema.Type>;

export const clearAddressDefault = (
  transaction: CustomerContextAddressRoutineInvoker,
  payload: ClearAddressDefaultPayload,
  purpose: 'BILLING' | 'DELIVERY',
  attribution: AddressPersistenceAttribution,
): Effect.Effect<ClearAddressDefaultResult, AddressDomainError> => {
  const decodeOutcome = (
    row: AddressDefaultsRow | undefined,
  ): Effect.Effect<ClearAddressDefaultResult, AddressDomainError> => {
    if (row?.outcome === 'ALREADY_CLEAR') {
      return Effect.succeed({
        defaults: defaultsFromRow(payload.profile, row),
        outcome: 'ALREADY_CLEAR',
      });
    }
    if (row?.outcome === 'CLEARED' && Option.isSome(row.cleared_saved_address_id)) {
      return Effect.succeed({
        clearedSavedAddressRef: resourceRef(payload.profile.profileRef.tenantId, row.cleared_saved_address_id.value),
        defaults: defaultsFromRow(payload.profile, row),
        outcome: 'CLEARED',
      });
    }
    return mapDefaultsFailure(row);
  };
  return transaction
    .invoke(changeAddressDefaultRoutine, [
      ...profileValues(payload.profile),
      'CLEAR',
      purpose,
      null,
      payload.expectedDefaultsRevision,
      payload.reason,
      attribution.principalId,
      attribution.actionInvocationId,
    ])
    .pipe(
      Effect.mapError(unavailable),
      Effect.flatMap(([row]) => decodeOutcome(row)),
    );
};

const ownerVerificationFailure = (
  code: 'OUTCOME_INDETERMINATE' | 'OWNER_UNAVAILABLE',
  reason: string,
  retryable: boolean,
  cause?: unknown,
) => {
  const failure = new ProfileReconciliationOwnerVerificationFailure({
    code,
    owner: 'ADDRESS_BOOK',
    reason,
    retryable,
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', {
      configurable: true,
      value: cause,
    });
  }
  return failure;
};

const verifiedAddressReconciliationFromRow = (
  row: typeof AddressReconciliationRowSchema.Type,
): ProfileReconciliationOwnerVerification | undefined =>
  Option.all({
    correlationRef: row.correlation_ref,
    evidenceRef: row.evidence_ref,
    status: row.status,
  }).pipe(
    Option.map(({ correlationRef, evidenceRef, status }): ProfileReconciliationOwnerVerification => ({
      _tag: 'VERIFIED',
      correlationRef,
      durableOutcome: {
        evidenceRef,
        owner: 'ADDRESS_BOOK',
        status,
      },
    })),
    Option.getOrUndefined,
  );

const addressReconciliationConflictFromRow = (
  outcome: 'CONFLICT' | 'NOT_FOUND',
): ProfileReconciliationOwnerVerification => ({
  _tag: 'CONFLICT',
  owner: 'ADDRESS_BOOK',
  reason:
    outcome === 'NOT_FOUND'
      ? 'The exact reconciliation case and survivor membership were not found'
      : 'The losing profiles still own Current address-book state',
});

const addressReconciliationVerificationFromRow = (
  row: typeof AddressReconciliationRowSchema.Type | undefined,
): Effect.Effect<ProfileReconciliationOwnerVerification, ProfileReconciliationOwnerVerificationFailure> => {
  // oxlint-disable-next-line effect-native/prefer-match-over-tag-switch, typescript/switch-exhaustiveness-check -- Missing or unrecognized owner evidence intentionally follows the existing indeterminate failure default.
  switch (row?.outcome) {
    case 'VERIFIED': {
      const verified = verifiedAddressReconciliationFromRow(row);
      if (verified !== undefined) {
        return Effect.succeed(verified);
      }
      return Effect.fail(
        ownerVerificationFailure(
          'OUTCOME_INDETERMINATE',
          'Address Book reconciliation verification returned invalid evidence',
          false,
        ),
      );
    }
    case 'CONFLICT':
    case 'NOT_FOUND': {
      return Effect.succeed(addressReconciliationConflictFromRow(row.outcome));
    }
    case 'OWNER_UNAVAILABLE': {
      return Effect.fail(
        ownerVerificationFailure(
          'OWNER_UNAVAILABLE',
          'Address Book reconciliation evidence is temporarily unavailable',
          true,
        ),
      );
    }
    default: {
      return Effect.fail(
        ownerVerificationFailure(
          'OUTCOME_INDETERMINATE',
          'Address Book reconciliation verification returned invalid evidence',
          false,
        ),
      );
    }
  }
};

export const addressBookReconciliationOwnerVerifierForTransaction = (
  transaction: CustomerContextAddressRoutineInvoker,
  scope: OperationalScope,
): ProfileReconciliationOwnerEvidenceVerifier => ({
  owner: 'ADDRESS_BOOK',
  verify: (
    request: ProfileReconciliationOwnerVerificationRequest,
    context: ProfileReconciliationOwnerVerificationContext,
  ) => {
    if (
      request.desiredOutcome.owner !== 'ADDRESS_BOOK' ||
      request.caseRef.tenantId !== scope.tenantId ||
      request.survivorProfileRef.tenantId !== scope.tenantId ||
      context.tenantId !== scope.tenantId ||
      context.legalEntityId !== scope.legalEntityId
    ) {
      return Effect.succeed({
        _tag: 'CONFLICT',
        owner: 'ADDRESS_BOOK',
        reason: 'Address Book reconciliation verification scope or owner does not match',
      });
    }
    return transaction
      .invoke(verifyAddressBookReconciliationRoutine, [
        request.caseRef.resourceId,
        request.survivorProfileRef.resourceId,
        request.expectedCaseRevision,
        request.expectedEventVersion,
        request.effectiveAt,
        request.resultingState,
        request.reason,
        context.actorPrincipalId,
        context.actionInvocationId,
        addressBookReconciliationPolicyVersion,
      ])
      .pipe(
        Effect.mapError((failure) =>
          ownerVerificationFailure(
            'OWNER_UNAVAILABLE',
            'Address Book reconciliation evidence is temporarily unavailable',
            true,
            failure,
          ),
        ),
        Effect.flatMap(([row]) => addressReconciliationVerificationFromRow(row)),
      );
  },
});

const addressDecisionRejected = (
  code: ProfileReconciliationActionRejected['code'],
  reason: string,
  retryable: boolean,
) => new ProfileReconciliationActionRejected({ code, reason, retryable });

/** The routine answers each removal in the shape the ordinary removal publishes. */
const EndedAddressFactsSchema = Schema.Struct({ removed: Schema.Array(SavedAddressRemovedPayloadSchema) });

const endedAddressFactsRejection = (outcome: string | undefined) => {
  if (outcome === 'RECONCILIATION_NOT_FOUND' || outcome === 'RECONCILIATION_OUT_OF_ORDER') {
    return addressDecisionRejected(outcome, 'The reconciliation case is not the one this ending was decided on', false);
  }
  return addressDecisionRejected(
    'CURRENT_STATE_CONFLICT',
    'The named facts are not exactly those of a retiring profile of this case and survivor',
    false,
  );
};

const endingUnavailable = (detail: string) =>
  addressDecisionRejected('PERSISTENCE_UNAVAILABLE', `The address facts could not be ended: ${detail}`, true);

/** Ends a retiring profile's addresses and defaults inside its open case; answers each removal to publish. */
export const reconciliationAddressFactsForTransaction = (
  transaction: CustomerContextAddressRoutineInvoker,
  scope: OperationalScope,
): EndReconciliationAddressFactsServices => ({
  end: Effect.fn('AddressPersistence.endReconciliationAddressFacts')(function* endAddressFacts(payload, context) {
    const [row] = yield* transaction
      .invoke(endReconciliationAddressFactsRoutine, [
        payload.caseRef.resourceId,
        payload.survivorProfileRef.resourceId,
        payload.losingProfileRef.resourceId,
        payload.expectedRevision,
        payload.expectedEventVersion,
        payload.addresses.map(({ expectedRevision, savedAddressRef }) => ({
          expectedRevision,
          factId: savedAddressRef.resourceId,
        })),
        payload.defaults.map(({ addressDefaultId, expectedRevision }) => ({
          expectedRevision,
          factId: addressDefaultId,
        })),
        payload.reason,
        context.actionInvocationId,
        scope.principalId,
      ])
      .pipe(Effect.mapError((failure) => endingUnavailable(failure.routineKey)));
    if (row?.outcome !== 'RECONCILIATION_ADDRESS_FACTS_ENDED') {
      return yield* endedAddressFactsRejection(row?.outcome);
    }
    const { removed } = yield* Schema.decodeUnknownEffect(EndedAddressFactsSchema)(row.payload).pipe(
      Effect.mapError((failure) => endingUnavailable(failure.message)),
    );
    return removed;
  }),
});

/** The explicit decision about the retiring profiles' removed and ended address facts; the routine derives its evidence. */
export const addressBookReconciliationDecisionForTransaction = (
  transaction: CustomerContextAddressRoutineInvoker,
  scope: OperationalScope,
): RecordAddressBookReconciliationDecisionServices => ({
  record: (payload, context) =>
    transaction
      .invoke(recordAddressBookReconciliationReceiptRoutine, [
        payload.caseRef.resourceId,
        payload.survivorProfileRef.resourceId,
        payload.expectedRevision,
        payload.expectedEventVersion,
        payload.effectiveAt,
        payload.resultingState,
        payload.reason,
        scope.principalId,
        context.actionInvocationId,
      ])
      .pipe(
        Effect.mapError((failure) =>
          addressDecisionRejected(
            'PERSISTENCE_UNAVAILABLE',
            `The Address Book decision could not be recorded: ${failure.routineKey}`,
            true,
          ),
        ),
        Effect.flatMap(([row]) =>
          row?.outcome === 'VERIFIED' && Option.isSome(row.evidence_ref)
            ? Effect.succeed({
                caseRef: payload.caseRef,
                evidenceRef: row.evidence_ref.value,
                outcome: 'ADDRESS_BOOK_DECISION_RECORDED' as const,
              })
            : Effect.fail(
                addressDecisionRejected(
                  row?.outcome === 'NOT_FOUND' ? 'RECONCILIATION_NOT_FOUND' : 'CURRENT_STATE_CONFLICT',
                  'The case changed, or a retiring profile still holds a Current address or default',
                  false,
                ),
              ),
        ),
      ),
});

const validateTenant = (scope: OperationalScope, profile: AddressBookProfile) =>
  profile.profileRef.tenantId === scope.tenantId &&
  (profile.kind === 'RETAIL' || profile.counterpartyRef.tenantId === scope.tenantId);

const validateOriginTenant = (scope: OperationalScope, origin: SavedAddressOrigin | undefined) =>
  origin === undefined ||
  origin.kind === 'COMMERCE_ONLY' ||
  (origin.partyRef.tenantId === scope.tenantId && origin.contactPointRef.tenantId === scope.tenantId);

const validateSavedAddressTenant = (
  scope: OperationalScope,
  profile: AddressBookProfile,
  savedAddressTenantId: string,
) => validateTenant(scope, profile) && savedAddressTenantId === scope.tenantId;

const invokeList = (
  transaction: CustomerContextAddressRoutineInvoker,
  scope: OperationalScope,
  profile: AddressBookProfile,
) => {
  if (!validateTenant(scope, profile)) {
    return Effect.fail(unavailable(scopeMismatchDependency));
  }
  return transaction.invoke(listSavedAddressesRoutine, profileValues(profile)).pipe(Effect.mapError(unavailable));
};

const invokeDetail = (
  transaction: CustomerContextAddressRoutineInvoker,
  scope: OperationalScope,
  profile: AddressBookProfile,
  resourceId: string,
) => {
  if (!validateTenant(scope, profile)) {
    return Effect.fail(unavailable(scopeMismatchDependency));
  }
  return transaction
    .invoke(readSavedAddressRoutine, [...profileValues(profile), resourceId])
    .pipe(Effect.mapError(unavailable));
};

const invokeDefaults = (
  transaction: CustomerContextAddressRoutineInvoker,
  scope: OperationalScope,
  profile: AddressBookProfile,
) => {
  if (!validateTenant(scope, profile)) {
    return Effect.fail(unavailable(scopeMismatchDependency));
  }
  return transaction.invoke(readAddressDefaultsRoutine, profileValues(profile)).pipe(Effect.mapError(unavailable));
};

/** Read-only owner facts used to detect changes while Party evidence is acquired. */
export const AddressPreparationSnapshotSchema = Schema.Struct({
  defaults: Schema.Array(AddressDefaultsRowSchema),
  detail: Schema.Array(AddressRowSchema),
  list: Schema.Array(AddressRowSchema),
});
export const addressPreparationSnapshot = Effect.fn('AddressPersistence.addressPreparationSnapshot')(
  function* loadAddressPreparationSnapshot(
    transaction: CustomerContextAddressRoutineInvoker,
    scope: OperationalScope,
    payload: AddSavedAddressPayload | UpdateSavedAddressPayload,
    savedAddressId: string | undefined,
  ) {
    const [list, defaults, detail] = yield* Effect.all(
      [
        invokeList(transaction, scope, payload.profile),
        invokeDefaults(transaction, scope, payload.profile),
        savedAddressId === undefined
          ? Effect.succeed([])
          : invokeDetail(transaction, scope, payload.profile, savedAddressId),
      ],
      { concurrency: 1 },
    );
    return { defaults, detail, list };
  },
);

const readUnavailable = (dependency: string, cause?: unknown) => {
  const failure = new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: `Address Book dependency unavailable: ${dependency}`,
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', {
      configurable: true,
      value: cause,
    });
  }
  return failure;
};

const detailResponseFromRows = (
  profile: AddressBookProfile,
  rows: readonly AddressRow[],
): Effect.Effect<SavedAddressDetailResponse, ReadHandlerNotFound | ReadHandlerUnavailable> => {
  const [row] = rows;
  if (row === undefined || row.outcome !== 'FOUND' || !Option.contains(row.lifecycle, 'ACTIVE')) {
    return Effect.fail(
      new ReadHandlerNotFound({
        code: 'read_handler_not_found',
        reason: 'Saved Address not found',
      }),
    );
  }
  return addressFromRow(profile, row).pipe(
    Effect.mapError((failure) => readUnavailable('persistence', failure)),
    Effect.map((address): SavedAddressDetailResponse => ({ address })),
  );
};

export const addressReadServicesForTransaction = (
  transaction: CustomerContextAddressRoutineInvoker,
  scope: OperationalScope,
) => ({
  defaults: (
    input: SavedAddressDefaultsRequest,
    tenantId: string,
  ): Effect.Effect<SavedAddressDefaultsResponse, ReadHandlerUnavailable> => {
    if (tenantId !== scope.tenantId) {
      return Effect.fail(readUnavailable('scope'));
    }
    return invokeDefaults(transaction, scope, input.profile).pipe(
      Effect.mapError((failure) => readUnavailable('persistence', failure)),
      Effect.flatMap(([row]) =>
        row === undefined || row.outcome !== 'PRESENT'
          ? Effect.fail(readUnavailable('profile'))
          : Effect.succeed({ defaults: defaultsFromRow(input.profile, row) }),
      ),
    );
  },
  detail: (
    input: SavedAddressDetailRequest,
    tenantId: string,
  ): Effect.Effect<SavedAddressDetailResponse, ReadHandlerNotFound | ReadHandlerUnavailable> => {
    if (
      tenantId !== scope.tenantId ||
      !validateSavedAddressTenant(scope, input.profile, input.savedAddressRef.tenantId)
    ) {
      return Effect.fail(readUnavailable('scope'));
    }
    return invokeDetail(transaction, scope, input.profile, input.savedAddressRef.resourceId).pipe(
      Effect.mapError((failure) => readUnavailable('persistence', failure)),
      Effect.flatMap((rows) => detailResponseFromRows(input.profile, rows)),
    );
  },
  list: (
    input: SavedAddressListRequest,
    tenantId: string,
  ): Effect.Effect<SavedAddressListResponse, ReadHandlerUnavailable> => {
    if (tenantId !== scope.tenantId) {
      return Effect.fail(readUnavailable('scope'));
    }
    return invokeList(transaction, scope, input.profile).pipe(
      Effect.mapError((failure) => readUnavailable('persistence', failure)),
      Effect.flatMap((rows) => {
        if (rows[0]?.outcome === 'PROFILE_NOT_FOUND' || rows[0]?.outcome === 'SUBJECT_MISMATCH') {
          return Effect.fail(readUnavailable('profile'));
        }
        const decoders: ReturnType<typeof addressFromRow>[] = [];
        for (const row of rows) {
          if (row.outcome === 'FOUND' && Option.contains(row.lifecycle, 'ACTIVE')) {
            decoders.push(addressFromRow(input.profile, row));
          }
        }
        return Effect.all(decoders, { concurrency: 1 }).pipe(
          Effect.mapError((failure) => readUnavailable('persistence', failure)),
          Effect.map((addresses) => ({ addresses })),
        );
      }),
    );
  },
});

export interface AddressExternalResolutionPorts {
  readonly constructPolicyDestination: DeliveryDestinationPorts['constructPolicyDestination'];
  readonly constructPolicyRecipient: InvoiceRecipientPorts['constructPolicyRecipient'];
  readonly loadDeliveryDestinationCurrent: DeliveryDestinationPorts['loadCurrent'];
  readonly loadInvoiceRecipientCurrent: InvoiceRecipientPorts['loadCurrent'];
  readonly resolvePartyPostalAddress: (
    address: SavedAddress,
  ) => Effect.Effect<AddressLookup<ResolvedSavedPostalAddress>, AddressBookUnavailable>;
  readonly resolvePickupDestination: DeliveryDestinationPorts['resolvePickupDestination'];
  readonly validatePickupAvailability: DeliveryDestinationPorts['validatePickupAvailability'];
  readonly validatePostalAvailability: DeliveryDestinationPorts['validatePostalAvailability'];
  readonly validateRecipient: InvoiceRecipientPorts['validateRecipient'];
}

const missingExternal = <A>(dependency: string): Effect.Effect<A, AddressBookUnavailable> =>
  Effect.fail(unavailable(dependency));

export const failClosedAddressExternalResolutionPorts: AddressExternalResolutionPorts = {
  constructPolicyDestination: () => missingExternal('customer-commerce-policy'),
  constructPolicyRecipient: () => missingExternal('customer-commerce-policy'),
  loadDeliveryDestinationCurrent: () => missingExternal('fulfillment-and-purchase-context'),
  loadInvoiceRecipientCurrent: () => missingExternal('party-registry-and-purchase-context'),
  resolvePartyPostalAddress: () => missingExternal('party-registry'),
  resolvePickupDestination: () => missingExternal('pickup-destination-owner'),
  validatePickupAvailability: () => missingExternal('pickup-availability'),
  validatePostalAvailability: () => missingExternal('delivery-availability'),
  validateRecipient: () => missingExternal('tax-and-legal-policy'),
};

/**
 * Composition boundary for owner-published policy/currentness adapters. Missing owners remain
 * explicitly fail-closed, while production composition can supply every dependency without
 * granting the address module a database capability outside its own routines.
 */
export const composeAddressExternalResolutionPorts = (
  configured: Partial<AddressExternalResolutionPorts>,
): AddressExternalResolutionPorts => ({
  ...failClosedAddressExternalResolutionPorts,
  ...configured,
});

const resolvePostalAddress = (
  address: SavedAddress,
  external: AddressExternalResolutionPorts,
): Effect.Effect<AddressLookup<ResolvedSavedPostalAddress>, AddressBookUnavailable> => {
  if (address.origin.kind !== 'COMMERCE_ONLY') {
    return external.resolvePartyPostalAddress(address);
  }
  const { postalAddress } = address.origin;
  return postalAddress === undefined
    ? Effect.succeed(notFound<ResolvedSavedPostalAddress>())
    : Effect.succeed(
        found({
          kind: 'COMMERCE_ONLY' as const,
          postalAddress,
        }),
      );
};

const loadDefaultAddress = (
  transaction: CustomerContextAddressRoutineInvoker,
  scope: OperationalScope,
  profile: AddressBookProfile,
  savedAddressResourceId: Option.Option<string>,
  invalidReason: string,
): Effect.Effect<AddressDefaultLookup<SavedAddress>, AddressBookUnavailable> => {
  if (Option.isNone(savedAddressResourceId)) {
    return Effect.succeed({ kind: 'NONE' });
  }
  return invokeDetail(transaction, scope, profile, savedAddressResourceId.value).pipe(
    Effect.flatMap(([row]): Effect.Effect<AddressDefaultLookup<SavedAddress>, AddressBookUnavailable> =>
      row?.outcome === 'FOUND' && Option.contains(row.lifecycle, 'ACTIVE')
        ? addressFromRow(profile, row).pipe(
            Effect.map((address) => ({
              kind: 'FOUND' as const,
              value: address,
            })),
          )
        : Effect.succeed({ kind: 'INVALID', reason: invalidReason }),
    ),
  );
};

export const invoiceRecipientPortsForTransaction = (
  transaction: CustomerContextAddressRoutineInvoker,
  scope: OperationalScope,
  external: AddressExternalResolutionPorts = failClosedAddressExternalResolutionPorts,
): InvoiceRecipientPorts => ({
  constructPolicyRecipient: external.constructPolicyRecipient,
  loadCurrent: external.loadInvoiceRecipientCurrent,
  loadDefaultBillingAddress: (profile) =>
    invokeDefaults(transaction, scope, profile).pipe(
      Effect.flatMap(([defaults]) => {
        if (defaults === undefined || defaults.outcome !== 'PRESENT') {
          return Effect.fail(unavailable('commerce.customer-context.address-profile'));
        }
        return loadDefaultAddress(
          transaction,
          scope,
          profile,
          defaults.billing_saved_address_id,
          'The configured billing default does not resolve to an active address',
        );
      }),
    ),
  loadSavedAddress: ({ profile, resourceId }) =>
    invokeDetail(transaction, scope, profile, resourceId).pipe(
      Effect.flatMap(([row]) =>
        row?.outcome === 'FOUND' && Option.contains(row.lifecycle, 'ACTIVE')
          ? addressFromRow(profile, row).pipe(Effect.map(found))
          : Effect.succeed(notFound<SavedAddress>()),
      ),
    ),
  resolvePostalAddress: (address) => resolvePostalAddress(address, external),
  validateRecipient: external.validateRecipient,
});

export const deliveryDestinationPortsForTransaction = (
  transaction: CustomerContextAddressRoutineInvoker,
  scope: OperationalScope,
  external: AddressExternalResolutionPorts = failClosedAddressExternalResolutionPorts,
): DeliveryDestinationPorts => ({
  constructPolicyDestination: external.constructPolicyDestination,
  loadCurrent: external.loadDeliveryDestinationCurrent,
  loadDefaultDeliveryAddress: (profile) =>
    invokeDefaults(transaction, scope, profile).pipe(
      Effect.flatMap(([defaults]) => {
        if (defaults === undefined || defaults.outcome !== 'PRESENT') {
          return Effect.fail(unavailable('commerce.customer-context.address-profile'));
        }
        return loadDefaultAddress(
          transaction,
          scope,
          profile,
          defaults.delivery_saved_address_id,
          'The configured delivery default does not resolve to an active address',
        );
      }),
    ),
  loadSavedAddress: ({ profile, resourceId }) =>
    invokeDetail(transaction, scope, profile, resourceId).pipe(
      Effect.flatMap(([row]) =>
        row?.outcome === 'FOUND' && Option.contains(row.lifecycle, 'ACTIVE')
          ? addressFromRow(profile, row).pipe(Effect.map(found))
          : Effect.succeed(notFound<SavedAddress>()),
      ),
    ),
  resolvePickupDestination: external.resolvePickupDestination,
  resolvePostalAddress: (address) => resolvePostalAddress(address, external),
  validatePickupAvailability: external.validatePickupAvailability,
  validatePostalAvailability: external.validatePostalAvailability,
});

export const addressActionPersistenceForTransaction = (
  transaction: CustomerContextAddressRoutineInvoker,
  scope: OperationalScope,
  validatePartySource: (
    payload: AddSavedAddressPayload | UpdateSavedAddressPayload,
  ) => Effect.Effect<void, typeof AddressBookDomainErrorSchema.Type> = () => Effect.fail(unavailable('party-registry')),
  written: SavedAddressWritten = noStaffWrite,
) => ({
  add: (payload: AddSavedAddressPayload, attribution: AddressPersistenceAttribution) =>
    validateTenant(scope, payload.profile) && validateOriginTenant(scope, payload.origin)
      ? addSavedAddress(transaction, payload, attribution, written, scope.legalEntityId)
      : Effect.fail(notFoundError(profileAnotherTenantReason)),
  clear: (
    payload: ClearAddressDefaultPayload,
    purpose: 'BILLING' | 'DELIVERY',
    attribution: AddressPersistenceAttribution,
  ) =>
    validateTenant(scope, payload.profile)
      ? clearAddressDefault(transaction, payload, purpose, attribution)
      : Effect.fail(notFoundError(profileAnotherTenantReason)),
  remove: (payload: RemoveSavedAddressPayload, attribution: AddressPersistenceAttribution) =>
    validateSavedAddressTenant(scope, payload.profile, payload.savedAddressRef.tenantId)
      ? removeSavedAddress(transaction, payload, attribution, written, scope.legalEntityId)
      : Effect.fail(notFoundError(profileAnotherTenantReason)),
  set: (
    payload: SetAddressDefaultPayload,
    purpose: 'BILLING' | 'DELIVERY',
    attribution: AddressPersistenceAttribution,
  ) =>
    validateSavedAddressTenant(scope, payload.profile, payload.savedAddressRef.tenantId)
      ? setAddressDefault(transaction, payload, purpose, attribution)
      : Effect.fail(notFoundError(profileAnotherTenantReason)),
  update: (payload: UpdateSavedAddressPayload, attribution: AddressPersistenceAttribution) =>
    validateSavedAddressTenant(scope, payload.profile, payload.savedAddressRef.tenantId) &&
    validateOriginTenant(scope, payload.origin)
      ? updateSavedAddress(transaction, payload, attribution, written, scope.legalEntityId)
      : Effect.fail(notFoundError(profileAnotherTenantReason)),
  validatePartySource,
});

export const addressRoutineAllowlist = Object.freeze([
  listSavedAddressesRoutine,
  readSavedAddressRoutine,
  readAddressDefaultsRoutine,
  addSavedAddressRoutine,
  updateSavedAddressRoutine,
  removeSavedAddressRoutine,
  changeAddressDefaultRoutine,
  endReconciliationAddressFactsRoutine,
  recordAddressBookReconciliationReceiptRoutine,
  verifyAddressBookReconciliationRoutine,
]);
