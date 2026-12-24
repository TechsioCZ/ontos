import {
  ReadHandlerNotFound,
  ReadHandlerUnavailable,
  ScopedRoutineInvocationError,
  scopedRoutineInvokerFromTransaction,
} from '@app/core-runtime';
import { Effect, Option, Record, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  addSavedAddress,
  addressBookReconciliationOwnerVerifierForTransaction,
  addressActionPersistenceForTransaction,
  addressReadServicesForTransaction,
  addressRoutineAllowlist,
  clearAddressDefault,
  deliveryDestinationPortsForTransaction,
  failClosedAddressExternalResolutionPorts,
  invoiceRecipientPortsForTransaction,
  removeSavedAddress,
  setAddressDefault,
  updateSavedAddress,
} from '../../src/persistence/address-persistence.ts';
import type { CustomerContextAddressRoutineInvoker } from '../../src/persistence/address-persistence.ts';
import {
  ProfileReconciliationOwnerConflictSchema,
  ProfileReconciliationOwnerVerificationRequestSchema,
  ProfileReconciliationOwnerVerifiedSchema,
} from '../../shared/actions/resolve-profile-reconciliation.ts';
import {
  AddressBookDomainErrorSchema,
  AddressBookUnavailable,
  SavedAddressConflictSchema,
} from '../../shared/domain/address-errors.ts';
import type { PostalAddress, SavedAddress, SavedAddressDefaults } from '../../shared/domain/address-book.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const profileId = '30000000-0000-4000-8000-000000000001';
const addressId = '40000000-0000-4000-8000-000000000001';
const principalId = '50000000-0000-4000-8000-000000000001';
const actionInvocationId = '60000000-0000-4000-8000-000000000001';
const profile = {
  kind: 'RETAIL',
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: profileId,
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId,
  },
} as const;
const scope = {
  authContextRef: 'better-auth-session:test',
  authMethod: 'session',
  correlationId: 'correlation-1',
  legalEntityId,
  principalId,
  tenantId,
} as const;
const postal = {
  addressLine1: '1 Main Street',
  city: 'Prague',
  countryCode: 'CZ',
  postalCode: '11000',
} as const;
const commerceOnlyAddPayload = {
  label: 'Head office',
  origin: { kind: 'COMMERCE_ONLY', postalAddress: postal },
  profile,
  purposes: ['BILLING', 'DELIVERY'],
  reason: 'Add purchasing address',
} as const;

interface TestAddressRow {
  readonly address_line_1: string | null;
  readonly address_line_2: string | null;
  readonly administrative_area: string | null;
  readonly city: string | null;
  readonly cleared_purposes: readonly ('BILLING' | 'DELIVERY')[];
  readonly country_code: string | null;
  readonly label: string | null;
  readonly lifecycle: 'ACTIVE' | 'REMOVED' | null;
  readonly organization_name: string | null;
  readonly outcome: string;
  readonly party_contact_point_resource_id: string | null;
  readonly party_contact_point_revision: number | null;
  readonly party_resource_id: string | null;
  readonly phone_number: string | null;
  readonly postal_code: string | null;
  readonly purposes: readonly ('BILLING' | 'DELIVERY')[];
  readonly recipient_name: string | null;
  readonly revision: number;
  readonly saved_address_id: string | null;
  readonly source_kind: 'COMMERCE_ONLY' | 'PARTY_BACKED' | null;
}

const addressRow = (overrides: Partial<TestAddressRow> = {}): TestAddressRow => ({
  address_line_1: postal.addressLine1,
  address_line_2: null,
  administrative_area: null,
  city: postal.city,
  cleared_purposes: [],
  country_code: postal.countryCode,
  label: 'Head office',
  lifecycle: 'ACTIVE',
  organization_name: null,
  outcome: 'FOUND',
  party_contact_point_resource_id: null,
  party_contact_point_revision: null,
  party_resource_id: null,
  phone_number: null,
  postal_code: postal.postalCode,
  purposes: ['BILLING', 'DELIVERY'],
  recipient_name: null,
  revision: 1,
  saved_address_id: addressId,
  source_kind: 'COMMERCE_ONLY',
  ...overrides,
});

const transactionReturning = (rows: readonly unknown[]): CustomerContextAddressRoutineInvoker => ({
  invoke: (routine) => Effect.succeed(Schema.decodeUnknownSync(Schema.Array(routine.resultSchema))(rows)),
});

it('publishes only immutable exact scoped-routine allowlist entries', () => {
  expect(addressRoutineAllowlist.map(({ name, routineKey }) => [name, routineKey])).toEqual([
    ['list_saved_addresses', 'address-book.list'],
    ['read_saved_address', 'address-book.read'],
    ['read_address_defaults', 'address-book.defaults.read'],
    ['add_saved_address', 'address-book.add'],
    ['update_saved_address', 'address-book.update'],
    ['remove_saved_address', 'address-book.remove'],
    ['change_address_default', 'address-book.defaults.change'],
    ['end_reconciliation_address_facts', 'address-book.reconciliation.facts-end'],
    ['record_address_book_reconciliation_receipt', 'address-book.reconciliation.receipt-record'],
    ['verify_address_book_reconciliation', 'address-book.reconciliation.verify'],
  ]);
  for (const routine of addressRoutineAllowlist) {
    expect(Object.isFrozen(routine)).toBe(true);
    expect(routine.ownerModuleKey).toBe('commerce.customer-context');
    expect(routine.parameters.slice(0, 2)).toEqual([
      { source: 'tenantId', type: 'uuid' },
      { source: 'legalEntityId', type: 'uuid' },
    ]);
  }
});

it.effect('maps an added Commerce-only address and passes no caller-controlled operation scope', () =>
  Effect.gen(function* addAddress() {
    let values: readonly unknown[] = [];
    const transaction: CustomerContextAddressRoutineInvoker = {
      invoke: (routine, input) => {
        values = input;
        return Effect.succeed(
          Schema.decodeUnknownSync(Schema.Array(routine.resultSchema))([addressRow({ outcome: 'ADDED' })]),
        );
      },
    };
    const result = yield* addSavedAddress(transaction, commerceOnlyAddPayload, {
      actionInvocationId,
      principalId,
    });
    expect(result).toMatchObject({
      address: {
        lifecycle: 'ACTIVE',
        origin: { kind: 'COMMERCE_ONLY', postalAddress: postal },
        profile,
        revision: 1,
      },
      outcome: 'ADDED',
    });
    expect(values.slice(0, 3)).toEqual([profileId, 'RETAIL', null]);
    expect(values).not.toContain(tenantId);
    expect(values).not.toContain(legalEntityId);
    // The recipient, company and phone follow the actor and invocation; this Add states none of them.
    expect(values.slice(-6)).toEqual(['Add purchasing address', principalId, actionInvocationId, null, null, null]);
  }),
);

it.effect('stores the lines of an address without the whitespace a client pads them with', () =>
  Effect.gen(function* paddedAddress() {
    const sent: unknown[] = [];
    const transaction: CustomerContextAddressRoutineInvoker = {
      invoke: (routine, input) => {
        sent.push(input.find((value) => Schema.is(Schema.Struct({ city: Schema.String }))(value)));
        return Effect.succeed(
          Schema.decodeUnknownSync(Schema.Array(routine.resultSchema))([addressRow({ outcome: 'ADDED' })]),
        );
      },
    };
    const padded = {
      addressLine1: ' 1 Main Street',
      addressLine2: ' ',
      city: 'Prague  ',
      countryCode: 'CZ',
      postalCode: '11000\t',
      region: ' Bohemia ',
    };
    yield* addSavedAddress(
      transaction,
      { ...commerceOnlyAddPayload, origin: { kind: 'COMMERCE_ONLY', postalAddress: padded } },
      { actionInvocationId, principalId },
    );
    yield* addSavedAddress(
      transaction,
      { ...commerceOnlyAddPayload, origin: { kind: 'COMMERCE_ONLY', postalAddress: { ...postal, city: ' ' } } },
      { actionInvocationId, principalId },
    );
    expect(sent).toEqual([
      { ...postal, region: 'Bohemia' },
      { ...postal, city: '' },
    ]);
  }),
);

it.effect('returns a non-material REUSED outcome for an exact add replay', () =>
  Effect.gen(function* reuseAddress() {
    const result = yield* addSavedAddress(
      transactionReturning([addressRow({ outcome: 'REUSED' })]),
      commerceOnlyAddPayload,
      { actionInvocationId, principalId },
    );
    expect(result).toMatchObject({
      address: { savedAddressRef: { resourceId: addressId } },
      outcome: 'REUSED',
    });
  }),
);

it.effect('maps ambiguous add and ordinary source transition to explicit typed failures', () =>
  Effect.gen(function* explicitReconciliation() {
    const duplicate = yield* Effect.flip(
      addSavedAddress(
        transactionReturning([addressRow({ outcome: 'RECONCILIATION_REQUIRED' })]),
        commerceOnlyAddPayload,
        { actionInvocationId, principalId },
      ),
    );
    const transition = yield* Effect.flip(
      updateSavedAddress(
        transactionReturning([addressRow({ outcome: 'SOURCE_TRANSITION_REQUIRED' })]),
        {
          expectedRevision: 1,
          origin: {
            contactPointRef: {
              moduleId: 'party.registry',
              resourceId: '70000000-0000-4000-8000-000000000001',
              resourceType: 'party.registry.party-contact-point',
              tenantId,
            },
            kind: 'PARTY_BACKED',
            partyRef: {
              moduleId: 'party.registry',
              resourceId: '80000000-0000-4000-8000-000000000001',
              resourceType: 'party.registry.party',
              tenantId,
            },
            sourceRevision: 2,
          },
          profile,
          reason: 'Move to Party ownership',
          savedAddressRef: {
            moduleId: 'commerce.customer-context',
            resourceId: addressId,
            resourceType: 'commerce.customer-context.saved-address',
            tenantId,
          },
        },
        { actionInvocationId, principalId },
      ),
    );
    expect(duplicate.code).toBe('saved_address_reconciliation_required');
    expect(transition.code).toBe('saved_address_source_transition_required');
  }),
);

it.effect('permits only an explicit, current-kind-bound source transition', () =>
  Effect.gen(function* explicitSourceTransition() {
    let values: readonly unknown[] = [];
    const transaction: CustomerContextAddressRoutineInvoker = {
      invoke: (routine, input) => {
        values = input;
        return Effect.succeed(
          Schema.decodeUnknownSync(Schema.Array(routine.resultSchema))([
            addressRow({
              address_line_1: null,
              city: null,
              country_code: null,
              outcome: 'UPDATED',
              party_contact_point_resource_id: '70000000-0000-4000-8000-000000000001',
              party_contact_point_revision: 2,
              party_resource_id: '80000000-0000-4000-8000-000000000001',
              postal_code: null,
              revision: 2,
              source_kind: 'PARTY_BACKED',
            }),
          ]),
        );
      },
    };
    const result = yield* updateSavedAddress(
      transaction,
      {
        expectedRevision: 1,
        origin: {
          contactPointRef: {
            moduleId: 'party.registry',
            resourceId: '70000000-0000-4000-8000-000000000001',
            resourceType: 'party.registry.party-contact-point',
            tenantId,
          },
          kind: 'PARTY_BACKED',
          partyRef: {
            moduleId: 'party.registry',
            resourceId: '80000000-0000-4000-8000-000000000001',
            resourceType: 'party.registry.party',
            tenantId,
          },
          sourceRevision: 2,
        },
        profile,
        reason: 'Customer approved moving ownership to Party Registry',
        savedAddressRef: {
          moduleId: 'commerce.customer-context',
          resourceId: addressId,
          resourceType: 'commerce.customer-context.saved-address',
          tenantId,
        },
        sourceTransition: {
          fromKind: 'COMMERCE_ONLY',
          toKind: 'PARTY_BACKED',
        },
      },
      { actionInvocationId, principalId },
    );
    expect(result).toMatchObject({
      address: { origin: { kind: 'PARTY_BACKED' }, revision: 2 },
      outcome: 'UPDATED',
    });
    expect(values.slice(-12, -6)).toEqual([
      true,
      'COMMERCE_ONLY',
      'PARTY_BACKED',
      'Customer approved moving ownership to Party Registry',
      principalId,
      actionInvocationId,
    ]);
    // Omitted recipient, company and phone are not supplied, so the owner keeps what it holds.
    expect(values.slice(-6)).toEqual([false, null, false, null, false, null]);
  }),
);

it.effect('returns atomic default-clear evidence from a purpose-losing update', () =>
  Effect.gen(function* updateAddress() {
    const result = yield* updateSavedAddress(
      transactionReturning([
        addressRow({
          cleared_purposes: ['DELIVERY'],
          outcome: 'UPDATED',
          purposes: ['BILLING'],
          revision: 2,
        }),
      ]),
      {
        expectedRevision: 1,
        profile,
        purposes: ['BILLING'],
        reason: 'No longer a delivery destination',
        savedAddressRef: {
          moduleId: 'commerce.customer-context',
          resourceId: addressId,
          resourceType: 'commerce.customer-context.saved-address',
          tenantId,
        },
      },
      { actionInvocationId, principalId },
    );
    expect(result).toMatchObject({
      address: { purposes: ['BILLING'], revision: 2 },
      clearedDefaults: ['DELIVERY'],
      outcome: 'UPDATED',
    });
  }),
);

it.effect('preserves a removed address while atomically clearing both defaults', () =>
  Effect.gen(function* removeAddress() {
    const result = yield* removeSavedAddress(
      transactionReturning([
        addressRow({
          cleared_purposes: ['BILLING', 'DELIVERY'],
          lifecycle: 'REMOVED',
          outcome: 'REMOVED',
          revision: 2,
        }),
      ]),
      {
        expectedRevision: 1,
        profile,
        reason: 'Address retired',
        savedAddressRef: {
          moduleId: 'commerce.customer-context',
          resourceId: addressId,
          resourceType: 'commerce.customer-context.saved-address',
          tenantId,
        },
      },
      { actionInvocationId, principalId },
    );
    expect(result).toMatchObject({
      address: { lifecycle: 'REMOVED', revision: 2 },
      clearedDefaults: ['BILLING', 'DELIVERY'],
      outcome: 'REMOVED',
    });
  }),
);

it.effect('maps atomic delivery set and billing clear default transitions', () =>
  Effect.gen(function* changeDefaults() {
    const setResult = yield* setAddressDefault(
      transactionReturning([
        {
          billing_saved_address_id: null,
          cleared_saved_address_id: null,
          delivery_saved_address_id: addressId,
          outcome: 'SET',
          revision: 3,
        },
      ]),
      {
        expectedDefaultsRevision: 2,
        profile,
        reason: 'Preferred delivery address',
        savedAddressRef: {
          moduleId: 'commerce.customer-context',
          resourceId: addressId,
          resourceType: 'commerce.customer-context.saved-address',
          tenantId,
        },
      },
      'DELIVERY',
      { actionInvocationId, principalId },
    );
    const clearResult = yield* clearAddressDefault(
      transactionReturning([
        {
          billing_saved_address_id: null,
          cleared_saved_address_id: addressId,
          delivery_saved_address_id: addressId,
          outcome: 'CLEARED',
          revision: 4,
        },
      ]),
      {
        expectedDefaultsRevision: 3,
        profile,
        reason: 'Billing preference cleared',
      },
      'BILLING',
      { actionInvocationId, principalId },
    );
    expect(setResult).toMatchObject({
      defaults: { delivery: { resourceId: addressId }, revision: 3 },
      outcome: 'SET',
    });
    expect(clearResult).toMatchObject({
      clearedSavedAddressRef: { resourceId: addressId },
      defaults: { delivery: { resourceId: addressId }, revision: 4 },
      outcome: 'CLEARED',
    });
  }),
);

it.effect('maps a serialized CAS miss to a typed conflict without SQL details', () =>
  Effect.gen(function* conflict() {
    const error = yield* Effect.flip(
      updateSavedAddress(
        transactionReturning([addressRow({ outcome: 'REVISION_CONFLICT', revision: 4 })]),
        {
          expectedRevision: 3,
          label: 'Warehouse',
          profile,
          reason: 'Rename address',
          savedAddressRef: {
            moduleId: 'commerce.customer-context',
            resourceId: addressId,
            resourceType: 'commerce.customer-context.saved-address',
            tenantId,
          },
        },
        { actionInvocationId, principalId },
      ),
    );
    expect(Schema.is(AddressBookDomainErrorSchema)(error)).toBe(true);
    if (Schema.is(SavedAddressConflictSchema)(error)) {
      expect(error.code).toBe('saved_address_conflict');
      expect(error.reason).not.toContain('SQL');
    }
  }),
);

it.effect('rejects a caller-supplied cross-Tenant nested reference before invoking a routine', () =>
  Effect.gen(function* rejectScopeMismatch() {
    let invoked = false;
    const transaction: CustomerContextAddressRoutineInvoker = {
      invoke: (routine) => {
        invoked = true;
        return Effect.succeed(Schema.decodeUnknownSync(Schema.Array(routine.resultSchema))([]));
      },
    };
    const services = addressActionPersistenceForTransaction(transaction, scope);
    const error = yield* Effect.flip(
      services.remove(
        {
          expectedRevision: 1,
          profile,
          reason: 'Address retired',
          savedAddressRef: {
            moduleId: 'commerce.customer-context',
            resourceId: addressId,
            resourceType: 'commerce.customer-context.saved-address',
            tenantId: 'another-tenant',
          },
        },
        { actionInvocationId, principalId },
      ),
    );
    const partyError = yield* Effect.flip(
      services.add(
        {
          origin: {
            contactPointRef: {
              moduleId: 'party.registry',
              resourceId: '70000000-0000-4000-8000-000000000001',
              resourceType: 'party.registry.party-contact-point',
              tenantId: 'another-tenant',
            },
            kind: 'PARTY_BACKED',
            partyRef: {
              moduleId: 'party.registry',
              resourceId: '80000000-0000-4000-8000-000000000001',
              resourceType: 'party.registry.party',
              tenantId,
            },
            sourceRevision: 1,
          },
          profile,
          purposes: ['BILLING'],
          reason: 'Add Party address',
        },
        { actionInvocationId, principalId },
      ),
    );
    expect(Schema.is(AddressBookDomainErrorSchema)(error)).toBe(true);
    expect(Schema.is(AddressBookDomainErrorSchema)(partyError)).toBe(true);
    expect(invoked).toBe(false);
  }),
);

it.effect('exposes no removed-history flag through the ordinary address-book list', () =>
  Effect.gen(function* activeOnlyList() {
    let values: readonly unknown[] = [];
    const transaction: CustomerContextAddressRoutineInvoker = {
      invoke: (routine, input) => {
        values = input;
        return Effect.succeed(
          Schema.decodeUnknownSync(Schema.Array(routine.resultSchema))([addressRow({ lifecycle: 'REMOVED' })]),
        );
      },
    };
    const result = yield* addressReadServicesForTransaction(transaction, scope).list({ profile }, tenantId);
    expect(values).toEqual([profileId, 'RETAIL', null]);
    expect(result.addresses).toEqual([]);
  }),
);

it.effect('distinguishes absent defaults from dangling defaults and hides removed addresses', () =>
  Effect.gen(function* defaultLookupEvidence() {
    const transaction: CustomerContextAddressRoutineInvoker = {
      invoke: (routine) => {
        const rows =
          routine.name === 'read_address_defaults'
            ? [
                {
                  billing_saved_address_id: addressId,
                  cleared_saved_address_id: null,
                  delivery_saved_address_id: null,
                  outcome: 'PRESENT',
                  revision: 2,
                },
              ]
            : [addressRow({ lifecycle: 'REMOVED' })];
        return Effect.succeed(Schema.decodeUnknownSync(Schema.Array(routine.resultSchema))(rows));
      },
    };
    const invoice = invoiceRecipientPortsForTransaction(transaction, scope);
    const delivery = deliveryDestinationPortsForTransaction(transaction, scope);
    const billing = yield* invoice.loadDefaultBillingAddress(profile);
    const deliveryDefault = yield* delivery.loadDefaultDeliveryAddress(profile);
    const explicitRemoved = yield* invoice.loadSavedAddress({
      profile,
      resourceId: addressId,
    });
    const detailFailure = yield* Effect.flip(
      addressReadServicesForTransaction(transaction, scope).detail(
        {
          profile,
          savedAddressRef: {
            moduleId: 'commerce.customer-context',
            resourceId: addressId,
            resourceType: 'commerce.customer-context.saved-address',
            tenantId,
          },
        },
        tenantId,
      ),
    );
    expect(billing.kind).toBe('INVALID');
    expect(deliveryDefault.kind).toBe('NONE');
    expect(explicitRemoved.kind).toBe('NOT_FOUND');
    expect(Schema.is(ReadHandlerNotFound)(detailFailure)).toBe(true);
  }),
);

it.effect('serves owner-local address reads and fails closed for unbound external decisions', () =>
  Effect.gen(function* readsAndExternalPorts() {
    const reads = addressReadServicesForTransaction(transactionReturning([addressRow()]), scope);
    const detail = yield* reads.detail(
      {
        profile,
        savedAddressRef: {
          moduleId: 'commerce.customer-context',
          resourceId: addressId,
          resourceType: 'commerce.customer-context.saved-address',
          tenantId,
        },
      },
      tenantId,
    );
    expect(detail.address.origin).toEqual({
      kind: 'COMMERCE_ONLY',
      postalAddress: postal,
    });

    const dependency = yield* Effect.flip(
      failClosedAddressExternalResolutionPorts.resolvePartyPostalAddress(detail.address),
    );
    expect(Schema.is(AddressBookUnavailable)(dependency)).toBe(true);
    if (Schema.is(AddressBookUnavailable)(dependency)) {
      expect(dependency.dependency).toBe('party-registry');
      expect(dependency.retryable).toBe(true);
    }
  }),
);

it.effect('maps routine failures to sanitized owner dependency errors', () =>
  Effect.gen(function* sanitizedFailure() {
    const transaction: CustomerContextAddressRoutineInvoker = {
      invoke: () =>
        Effect.fail(
          new ScopedRoutineInvocationError({
            code: 'scoped_routine_invocation_failed',
            constraint: Option.none(),
            ownerModuleKey: 'commerce.customer-context',
            postgresCode: Option.none(),
            reason: 'private SQL and values',
            routineKey: 'address-book.read',
          }),
        ),
    };
    const error = yield* Effect.flip(
      addressReadServicesForTransaction(transaction, scope).detail(
        {
          profile,
          savedAddressRef: {
            moduleId: 'commerce.customer-context',
            resourceId: addressId,
            resourceType: 'commerce.customer-context.saved-address',
            tenantId,
          },
        },
        tenantId,
      ),
    );
    expect(Schema.is(ReadHandlerUnavailable)(error)).toBe(true);
    if (Schema.is(ReadHandlerUnavailable)(error)) {
      expect(error.code).toBe('read_handler_unavailable');
      expect(error.reason).not.toContain('private SQL');
    }
  }),
);

it.effect('derives ADDRESS_BOOK reconciliation evidence without accepting caller proof', () =>
  Effect.gen(function* verifyAddressReconciliation() {
    let values: readonly unknown[] = [];
    const transaction: CustomerContextAddressRoutineInvoker = {
      invoke: (routine, input) => {
        values = input;
        return Effect.succeed(
          Schema.decodeUnknownSync(Schema.Array(routine.resultSchema))([
            {
              correlation_ref: 'address-book-owner:case:2:fingerprint',
              evidence_ref: 'address-book-reconciliation:case:fingerprint',
              outcome: 'VERIFIED',
              status: 'RESOLVED',
            },
          ]),
        );
      },
    };
    const verifier = addressBookReconciliationOwnerVerifierForTransaction(transaction, scope);
    const result = yield* verifier.verify(
      {
        caseRef: {
          moduleId: 'commerce.customer-context',
          resourceId: '90000000-0000-4000-8000-000000000001',
          resourceType: 'commerce.customer-context.profile-reconciliation-case',
          tenantId,
        },
        desiredOutcome: {
          owner: 'ADDRESS_BOOK',
          status: 'RESOLVED',
        },
        effectiveAt: '2026-09-09T12:00:00.000Z',
        expectedCaseRevision: 2,
        expectedEventVersion: 3n,
        reason: 'Complete the profile reconciliation',
        resultingState: 'ACTIVE',
        survivorProfileRef: { ...profile.profileRef, kind: 'RETAIL' },
      },
      {
        actionInvocationId,
        actorPrincipalId: principalId,
        legalEntityId,
        tenantId,
      },
    );
    expect(Schema.is(ProfileReconciliationOwnerVerifiedSchema)(result)).toBe(true);
    if (Schema.is(ProfileReconciliationOwnerVerifiedSchema)(result)) {
      expect(result.correlationRef).toBe('address-book-owner:case:2:fingerprint');
      expect(result.durableOutcome).toEqual({
        evidenceRef: 'address-book-reconciliation:case:fingerprint',
        owner: 'ADDRESS_BOOK',
        status: 'RESOLVED',
      });
    }
    expect(values).toEqual([
      '90000000-0000-4000-8000-000000000001',
      profileId,
      2,
      3n,
      '2026-09-09T12:00:00.000Z',
      'ACTIVE',
      'Complete the profile reconciliation',
      principalId,
      actionInvocationId,
      'address-book-reconciliation.v2',
    ]);
  }),
);

// Decode the request through the current contract so native brands, instants, and event versions remain authoritative.
const nativeReconciliationRequest = Schema.decodeUnknownSync(ProfileReconciliationOwnerVerificationRequestSchema)({
  caseRef: {
    moduleId: 'commerce.customer-context',
    resourceId: '90000000-0000-4000-8000-000000000001',
    resourceType: 'commerce.customer-context.profile-reconciliation-case',
    tenantId,
  },
  desiredOutcome: { owner: 'ADDRESS_BOOK', status: 'RESOLVED' },
  effectiveAt: '2026-09-09T12:00:00.000Z',
  expectedCaseRevision: 2,
  expectedEventVersion: '3',
  reason: 'Complete the profile reconciliation',
  resultingState: 'ACTIVE',
  survivorProfileRef: { ...profile.profileRef, kind: 'RETAIL' },
});
const nativeReconciliationContext = {
  actionInvocationId,
  actorPrincipalId: principalId,
  legalEntityId,
  tenantId,
};
const verifiedReconciliationRow = {
  correlation_ref: 'address-book-owner:case:2:fingerprint',
  evidence_ref: 'address-book-reconciliation:case:fingerprint',
  outcome: 'VERIFIED',
  status: 'RESOLVED',
};

// Raw SQL fixtures allow incomplete rows so the native result decoder, not a cast, rejects them.
interface ReconciliationWireRow {
  readonly after_facts_sha256?: string | null | undefined;
  readonly before_facts_sha256?: string | null | undefined;
  readonly correlation_ref?: string | null | undefined;
  readonly evidence_ref?: string | null | undefined;
  readonly outcome?: string;
  readonly postcondition_sha256?: string | null | undefined;
  readonly receipt_id?: string | null | undefined;
  readonly status?: string | null | undefined;
}

const verifyNativeReconciliation = (rows: readonly ReconciliationWireRow[]) =>
  addressBookReconciliationOwnerVerifierForTransaction(
    scopedRoutineInvokerFromTransaction(() => Effect.succeed(rows), scope),
    scope,
  ).verify(nativeReconciliationRequest, nativeReconciliationContext);

const undefinedReceiptValue = Option.getOrUndefined(Option.none<string>());
const reconciliationCodecCases = [
  { name: 'omitted receipt fields', wire: verifiedReconciliationRow },
  {
    name: 'null receipt fields',
    wire: {
      ...verifiedReconciliationRow,
      after_facts_sha256: null,
      before_facts_sha256: null,
      postcondition_sha256: null,
      receipt_id: null,
    },
  },
  {
    name: 'undefined receipt fields',
    wire: {
      ...verifiedReconciliationRow,
      after_facts_sha256: undefinedReceiptValue,
      before_facts_sha256: undefinedReceiptValue,
      postcondition_sha256: undefinedReceiptValue,
      receipt_id: undefinedReceiptValue,
    },
  },
  {
    name: 'populated receipt fields',
    wire: {
      ...verifiedReconciliationRow,
      after_facts_sha256: 'a'.repeat(64),
      before_facts_sha256: 'b'.repeat(64),
      postcondition_sha256: 'c'.repeat(64),
      receipt_id: 'receipt-one',
    },
  },
  {
    name: 'null reconciliation evidence',
    wire: {
      correlation_ref: null,
      evidence_ref: null,
      outcome: 'CONFLICT',
      status: null,
    },
  },
];

// The receipt routines answer reconciliation evidence; ending the address facts answers its own outcome and payload.
for (const routine of addressRoutineAllowlist.filter(
  ({ routineKey }) =>
    routineKey.startsWith('address-book.reconciliation.') && routineKey !== 'address-book.reconciliation.facts-end',
)) {
  for (const { name, wire } of reconciliationCodecCases) {
    it.effect(`${routine.routineKey} preserves ${name} through its native codec`, () =>
      Effect.gen(function* preserveReconciliationWire() {
        const decoded = yield* Schema.decodeUnknownEffect(routine.resultSchema)(wire);
        const encoded = yield* Schema.encodeUnknownEffect(routine.resultSchema)(decoded);
        expect(encoded).toStrictEqual(wire);
      }),
    );
  }
}

for (const status of ['RESOLVED', 'NOT_APPLICABLE'] as const) {
  it.effect(`maps native ${status} reconciliation evidence without changing the public result`, () =>
    Effect.gen(function* mapNativeVerifiedReconciliation() {
      const result = yield* verifyNativeReconciliation([{ ...verifiedReconciliationRow, status }]);
      expect(Schema.is(ProfileReconciliationOwnerVerifiedSchema)(result)).toBe(true);
      if (Schema.is(ProfileReconciliationOwnerVerifiedSchema)(result)) {
        expect(Object.keys(result)).toStrictEqual(['_tag', 'correlationRef', 'durableOutcome']);
        expect(result.correlationRef).toBe(verifiedReconciliationRow.correlation_ref);
        expect(result.durableOutcome).toStrictEqual({
          evidenceRef: verifiedReconciliationRow.evidence_ref,
          owner: 'ADDRESS_BOOK',
          status,
        });
      }
    }),
  );
}

for (const field of ['correlation_ref', 'evidence_ref', 'status'] as const) {
  it.effect(`fails closed when native VERIFIED evidence has null ${field}`, () =>
    Effect.gen(function* rejectIncompleteVerifiedEvidence() {
      const failure = yield* Effect.flip(verifyNativeReconciliation([{ ...verifiedReconciliationRow, [field]: null }]));
      expect(failure).toMatchObject({
        code: 'OUTCOME_INDETERMINATE',
        owner: 'ADDRESS_BOOK',
        retryable: false,
      });
    }),
  );

  it.effect(`fails closed when the native routine result omits required ${field}`, () =>
    Effect.gen(function* rejectMissingNativeEvidence() {
      const wire = Record.remove(verifiedReconciliationRow, field);
      const failure = yield* Effect.flip(verifyNativeReconciliation([wire]));
      expect(failure).toMatchObject({
        code: 'OWNER_UNAVAILABLE',
        owner: 'ADDRESS_BOOK',
        retryable: true,
      });
    }),
  );

  it.effect(`fails closed when the native routine result has undefined ${field}`, () =>
    Effect.gen(function* rejectUndefinedNativeEvidence() {
      const failure = yield* Effect.flip(
        verifyNativeReconciliation([{ ...verifiedReconciliationRow, [field]: undefinedReceiptValue }]),
      );
      expect(failure).toMatchObject({
        code: 'OWNER_UNAVAILABLE',
        owner: 'ADDRESS_BOOK',
        retryable: true,
      });
    }),
  );
}

for (const outcome of ['CONFLICT', 'NOT_FOUND'] as const) {
  it.effect(`preserves native reconciliation ${outcome} with absent evidence`, () =>
    Effect.gen(function* preserveNativeConflict() {
      const result = yield* verifyNativeReconciliation([
        { correlation_ref: null, evidence_ref: null, outcome, status: null },
      ]);
      expect(Schema.is(ProfileReconciliationOwnerConflictSchema)(result)).toBe(true);
      if (Schema.is(ProfileReconciliationOwnerConflictSchema)(result)) {
        expect(result.owner).toBe('ADDRESS_BOOK');
      }
    }),
  );
}

it.effect('preserves native reconciliation unavailability with absent evidence', () =>
  Effect.gen(function* preserveNativeUnavailability() {
    const failure = yield* Effect.flip(
      verifyNativeReconciliation([
        { correlation_ref: null, evidence_ref: null, outcome: 'OWNER_UNAVAILABLE', status: null },
      ]),
    );
    expect(failure).toMatchObject({ code: 'OWNER_UNAVAILABLE', owner: 'ADDRESS_BOOK', retryable: true });
  }),
);

it.effect('rejects a native routine result with an unknown reconciliation status', () =>
  Effect.gen(function* rejectUnknownNativeStatus() {
    const failure = yield* Effect.flip(
      verifyNativeReconciliation([{ ...verifiedReconciliationRow, status: 'UNKNOWN' }]),
    );
    expect(failure).toMatchObject({ code: 'OWNER_UNAVAILABLE', owner: 'ADDRESS_BOOK', retryable: true });
  }),
);

it.effect('fails closed when the native reconciliation routine returns no row', () =>
  Effect.gen(function* rejectMissingNativeRow() {
    const failure = yield* Effect.flip(verifyNativeReconciliation([]));
    expect(failure).toMatchObject({ code: 'OUTCOME_INDETERMINATE', owner: 'ADDRESS_BOOK', retryable: false });
  }),
);

const nullableAddressFields = [
  'address_line_1',
  'address_line_2',
  'administrative_area',
  'city',
  'country_code',
  'label',
  'lifecycle',
  'party_contact_point_resource_id',
  'party_contact_point_revision',
  'party_resource_id',
  'postal_code',
  'saved_address_id',
  'source_kind',
] as const;
const nullableDefaultFields = [
  'billing_saved_address_id',
  'cleared_saved_address_id',
  'delivery_saved_address_id',
] as const;
const defaultsWireRow = {
  billing_saved_address_id: null,
  cleared_saved_address_id: null,
  delivery_saved_address_id: null,
  outcome: 'PRESENT',
  revision: 2,
};
const nativeAddressTransactionReturning = (rows: readonly object[]): CustomerContextAddressRoutineInvoker =>
  scopedRoutineInvokerFromTransaction(() => Effect.succeed(rows), scope);

for (const routine of addressRoutineAllowlist.filter(
  ({ routineKey }) => !routineKey.startsWith('address-book.reconciliation.'),
)) {
  const isDefaultsRoutine = routine.routineKey.startsWith('address-book.defaults.');
  const wire: Readonly<Record<string, unknown>> = isDefaultsRoutine ? defaultsWireRow : { ...addressRow() };
  const nullableFields = isDefaultsRoutine ? nullableDefaultFields : nullableAddressFields;
  const populatedWire = isDefaultsRoutine
    ? {
        ...defaultsWireRow,
        billing_saved_address_id: addressId,
        cleared_saved_address_id: addressId,
        delivery_saved_address_id: addressId,
      }
    : addressRow({
        address_line_2: '',
        administrative_area: 'Central',
        party_contact_point_resource_id: 'contact-point-1',
        party_contact_point_revision: 2,
        party_resource_id: 'party-1',
      });
  const nullWire = { ...wire, ...Record.fromEntries(nullableFields.map((field) => [field, null])) };

  it.effect(`${routine.routineKey} preserves SQL null and populated row bytes through its native codec`, () =>
    Effect.gen(function* preserveNativeAddressWire() {
      for (const raw of [wire, populatedWire, nullWire]) {
        const decoded = yield* Schema.decodeUnknownEffect(routine.resultSchema)(raw);
        expect(yield* Schema.encodeUnknownEffect(routine.resultSchema)(decoded)).toStrictEqual(raw);
      }
    }),
  );

  it.effect(`${routine.routineKey} rejects omitted, undefined, and malformed nullable SQL columns`, () =>
    Effect.gen(function* rejectInvalidAddressWire() {
      for (const field of nullableFields) {
        for (const raw of [
          Record.remove(wire, field),
          { ...wire, [field]: undefinedReceiptValue },
          { ...wire, [field]: { invalid: true } },
        ]) {
          const failure = yield* Effect.flip(Schema.decodeUnknownEffect(routine.resultSchema)(raw));
          expect(Schema.isSchemaError(failure)).toBe(true);
        }
      }
    }),
  );
}

it.effect('keeps malformed address columns in the native typed failure channel', () =>
  Effect.gen(function* rejectMalformedNativeAddress() {
    for (const field of nullableAddressFields) {
      const wire = addressRow({ outcome: 'ADDED' });
      for (const raw of [
        Record.remove(wire, field),
        { ...wire, [field]: undefinedReceiptValue },
        { ...wire, [field]: { invalid: true } },
      ]) {
        const failure = yield* Effect.flip(
          addSavedAddress(nativeAddressTransactionReturning([raw]), commerceOnlyAddPayload, {
            actionInvocationId,
            principalId,
          }),
        );
        expect(Schema.is(AddressBookUnavailable)(failure)).toBe(true);
        expect(failure).toMatchObject({
          dependency: 'commerce.customer-context.persistence:address-book.add',
          retryable: true,
        });
      }
    }
  }),
);

it.effect('preserves absent, empty, and populated optional postal fields and labels', () =>
  Effect.gen(function* preserveOptionalAddressFields() {
    for (const addressLine2 of [null, '', 'Second floor']) {
      for (const region of [null, '', 'Central']) {
        for (const label of [null, '', 'Office']) {
          const result = yield* addSavedAddress(
            nativeAddressTransactionReturning([
              addressRow({
                address_line_2: addressLine2,
                administrative_area: region,
                label,
                outcome: 'ADDED',
              }),
            ]),
            commerceOnlyAddPayload,
            { actionInvocationId, principalId },
          );
          let expectedPostal: PostalAddress = { ...postal };
          if (addressLine2 !== null) {
            expectedPostal = { ...expectedPostal, addressLine2 };
          }
          if (region !== null) {
            expectedPostal = { ...expectedPostal, region };
          }
          let expectedAddress: SavedAddress = {
            lifecycle: 'ACTIVE',
            origin: { kind: 'COMMERCE_ONLY', postalAddress: expectedPostal },
            profile,
            purposes: ['BILLING', 'DELIVERY'],
            revision: 1,
            savedAddressRef: {
              moduleId: 'commerce.customer-context',
              resourceId: addressId,
              resourceType: 'commerce.customer-context.saved-address',
              tenantId,
            },
          };
          if (label !== null) {
            expectedAddress = { ...expectedAddress, label };
          }
          expect(result).toStrictEqual({ address: expectedAddress, outcome: 'ADDED' });
        }
      }
    }
  }),
);

it.effect('fails closed when decoded address rows lack required Commerce-only evidence', () =>
  Effect.gen(function* rejectNullAddressEvidence() {
    for (const field of [
      'address_line_1',
      'city',
      'country_code',
      'lifecycle',
      'postal_code',
      'saved_address_id',
      'source_kind',
    ]) {
      const failure = yield* Effect.flip(
        addSavedAddress(
          nativeAddressTransactionReturning([{ ...addressRow({ outcome: 'ADDED' }), [field]: null }]),
          commerceOnlyAddPayload,
          { actionInvocationId, principalId },
        ),
      );
      expect(Schema.is(AddressBookUnavailable)(failure)).toBe(true);
      expect(failure).toMatchObject({
        dependency: 'commerce.customer-context.persistence:invalid-address-row',
        retryable: true,
      });
    }
  }),
);

it.effect('preserves native Party provenance and rejects incomplete Party-backed rows', () =>
  Effect.gen(function* preserveNativePartyAddress() {
    const row = addressRow({
      address_line_1: null,
      city: null,
      country_code: null,
      outcome: 'ADDED',
      party_contact_point_resource_id: 'contact-point-1',
      party_contact_point_revision: 2,
      party_resource_id: 'party-1',
      postal_code: null,
      source_kind: 'PARTY_BACKED',
    });
    const result = yield* addSavedAddress(nativeAddressTransactionReturning([row]), commerceOnlyAddPayload, {
      actionInvocationId,
      principalId,
    });
    expect(result.address.origin).toStrictEqual({
      contactPointRef: {
        moduleId: 'party.registry',
        resourceId: 'contact-point-1',
        resourceType: 'party.registry.party-contact-point',
        tenantId,
      },
      kind: 'PARTY_BACKED',
      partyRef: {
        moduleId: 'party.registry',
        resourceId: 'party-1',
        resourceType: 'party.registry.party',
        tenantId,
      },
      sourceRevision: 2,
    });
    for (const field of ['party_contact_point_resource_id', 'party_contact_point_revision', 'party_resource_id']) {
      const failure = yield* Effect.flip(
        addSavedAddress(nativeAddressTransactionReturning([{ ...row, [field]: null }]), commerceOnlyAddPayload, {
          actionInvocationId,
          principalId,
        }),
      );
      expect(Schema.is(AddressBookUnavailable)(failure)).toBe(true);
    }
  }),
);

it.effect('preserves the exact optional billing and delivery keys from native default rows', () =>
  Effect.gen(function* preserveNativeDefaultKeys() {
    for (const billingId of [null, addressId]) {
      for (const deliveryId of [null, addressId]) {
        const result = yield* addressReadServicesForTransaction(
          nativeAddressTransactionReturning([
            { ...defaultsWireRow, billing_saved_address_id: billingId, delivery_saved_address_id: deliveryId },
          ]),
          scope,
        ).defaults({ profile }, tenantId);
        const ref = {
          moduleId: 'commerce.customer-context',
          resourceId: addressId,
          resourceType: 'commerce.customer-context.saved-address',
          tenantId,
        } as const;
        let expectedDefaults: SavedAddressDefaults = { profile, revision: 2 };
        if (billingId !== null) {
          expectedDefaults = { ...expectedDefaults, billing: ref };
        }
        if (deliveryId !== null) {
          expectedDefaults = { ...expectedDefaults, delivery: ref };
        }
        expect(result).toStrictEqual({ defaults: expectedDefaults });
      }
    }
  }),
);

it.effect('keeps malformed default columns in the native typed read failure channel', () =>
  Effect.gen(function* rejectMalformedNativeDefaults() {
    for (const field of nullableDefaultFields) {
      for (const raw of [
        Record.remove(defaultsWireRow, field),
        { ...defaultsWireRow, [field]: undefinedReceiptValue },
        { ...defaultsWireRow, [field]: { invalid: true } },
      ]) {
        const failure = yield* Effect.flip(
          addressReadServicesForTransaction(nativeAddressTransactionReturning([raw]), scope).defaults(
            { profile },
            tenantId,
          ),
        );
        expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
      }
    }
  }),
);

it.effect('does not manufacture cleared-default evidence from a native SQL null reference', () =>
  Effect.gen(function* rejectNullClearedAddress() {
    const failure = yield* Effect.flip(
      clearAddressDefault(
        nativeAddressTransactionReturning([{ ...defaultsWireRow, outcome: 'CLEARED' }]),
        { expectedDefaultsRevision: 2, profile, reason: 'Clear billing default' },
        'BILLING',
        { actionInvocationId, principalId },
      ),
    );
    expect(Schema.is(AddressBookUnavailable)(failure)).toBe(true);
    expect(failure).toMatchObject({
      dependency: 'commerce.customer-context.persistence:missing-default-outcome',
      retryable: true,
    });
  }),
);
