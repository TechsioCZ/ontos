import {
  ProfileBoundedKeySchema,
  ProfileInstantSchema,
  SellingLegalEntityRefSchema,
} from '@app/commerce-customer-context-contracts/domain/profile-fields';
import { CounterpartyRefSchema } from '@app/party-registry-contracts/resources/counterparty';
import { PartyRefSchema } from '@app/party-registry/resources/party';
import { Schema } from 'effect';

export {
  ProfileBoundedKeySchema,
  ProfileInstantSchema,
  SellingLegalEntityRefSchema,
} from '@app/commerce-customer-context-contracts/domain/profile-fields';

const BoundedReasonSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(1000));
const RevisionSchema = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0));
const ProfileActorSchema = Schema.Struct({
  actorId: ProfileBoundedKeySchema,
  actorType: Schema.Literals(['HUMAN', 'SERVICE', 'ASSISTED_SUPPORT']),
});

// oxlint-disable-next-line eslint/no-unused-vars -- Reserved private schema retained as part of the generated profile contract structure.
const CommerceCustomerProfileKindSchema = Schema.Literals(['RETAIL', 'COUNTERPARTY']);

export const CommerceCustomerProfileStateSchema = Schema.Literals(['ACTIVE', 'SUSPENDED', 'ARCHIVED']);
export type CommerceCustomerProfileState = typeof CommerceCustomerProfileStateSchema.Type;

export const RetailCustomerProfileSubjectSchema = Schema.Struct({
  kind: Schema.Literal('RETAIL'),
  partyRef: PartyRefSchema,
  sellingLegalEntityRef: SellingLegalEntityRefSchema,
}).check(
  Schema.makeFilter(({ partyRef, sellingLegalEntityRef }) =>
    partyRef.tenantId === sellingLegalEntityRef.tenantId
      ? undefined
      : {
          issue: 'Retail Party and Selling Legal Entity must belong to the same Tenant',
          path: ['sellingLegalEntityRef', 'tenantId'],
        },
  ),
);

/**
 * The subject of a read about the Retail profile its own caller is bound to: the caller states no Party, because the
 * owner rule decides it by the caller's Current binding to that exact profile (#1422). A stated Party is never
 * accepted here, so it can only be checked exactly as `RetailCustomerProfileSubjectSchema`.
 */
export const BoundRetailProfileSubjectSchema = Schema.Struct({
  kind: Schema.Literal('RETAIL'),
  partyRef: Schema.optionalKey(Schema.Never),
  sellingLegalEntityRef: SellingLegalEntityRefSchema,
});
export type BoundRetailProfileSubject = typeof BoundRetailProfileSubjectSchema.Type;

export const CounterpartyPurchasingProfileSubjectSchema = Schema.Struct({
  counterpartyRef: CounterpartyRefSchema,
  kind: Schema.Literal('COUNTERPARTY'),
  /** The currently authorized seller scope; this is evidence, never part of the global key. */
  sellingLegalEntityRef: Schema.optionalKey(SellingLegalEntityRefSchema),
});

export const CommerceCustomerProfileSubjectSchema = Schema.Union([
  RetailCustomerProfileSubjectSchema,
  CounterpartyPurchasingProfileSubjectSchema,
]);
export type CommerceCustomerProfileSubject = typeof CommerceCustomerProfileSubjectSchema.Type;

const ProfileLifecycleOperationSchema = Schema.Literals(['SUSPEND', 'REACTIVATE', 'ARCHIVE']);
export type ProfileLifecycleOperation = typeof ProfileLifecycleOperationSchema.Type;

const lifecycleTransitionTargets: Readonly<
  Record<ProfileLifecycleOperation, Partial<Record<CommerceCustomerProfileState, CommerceCustomerProfileState>>>
> = Object.freeze({
  ARCHIVE: Object.freeze({ ACTIVE: 'ARCHIVED', SUSPENDED: 'ARCHIVED' }),
  REACTIVATE: Object.freeze({ ARCHIVED: 'ACTIVE', SUSPENDED: 'ACTIVE' }),
  SUSPEND: Object.freeze({ ACTIVE: 'SUSPENDED' }),
});

const allowedLifecycleTransition = (
  operation: ProfileLifecycleOperation,
  fromState: CommerceCustomerProfileState,
  toState: CommerceCustomerProfileState,
): boolean => lifecycleTransitionTargets[operation][fromState] === toState;

// oxlint-disable-next-line eslint/no-unused-vars -- Reserved private schema retained as part of the generated profile contract structure.
const ProfileLifecycleTransitionSchema = Schema.Struct({
  actor: ProfileActorSchema,
  effectiveAt: ProfileInstantSchema,
  expectedRevision: RevisionSchema,
  fromState: CommerceCustomerProfileStateSchema,
  idempotencyKey: ProfileBoundedKeySchema,
  operation: ProfileLifecycleOperationSchema,
  reason: BoundedReasonSchema,
  toState: CommerceCustomerProfileStateSchema,
}).check(
  Schema.makeFilter(({ fromState, operation, toState }) =>
    allowedLifecycleTransition(operation, fromState, toState)
      ? undefined
      : 'operation, fromState, and toState do not form a supported profile lifecycle transition',
  ),
);

const ProfileLifecycleDecisionSchema = Schema.Union([
  Schema.Struct({
    currentRevision: RevisionSchema,
    currentState: CommerceCustomerProfileStateSchema,
    outcome: Schema.Literal('CURRENT_STATE_CONFLICT'),
  }),
  Schema.Struct({
    currentRevision: RevisionSchema,
    currentState: CommerceCustomerProfileStateSchema,
    outcome: Schema.Literal('INVALID_LIFECYCLE_TRANSITION'),
    requestedOperation: ProfileLifecycleOperationSchema,
  }),
  Schema.Struct({
    currentRevision: RevisionSchema,
    currentState: CommerceCustomerProfileStateSchema,
    outcome: Schema.Literal('PROFILE_RECONCILIATION_REQUIRED'),
  }),
  Schema.Struct({
    currentRevision: RevisionSchema,
    currentState: CommerceCustomerProfileStateSchema,
    outcome: Schema.Literal('DEPENDENCY_UNAVAILABLE'),
  }),
  Schema.Struct({
    currentRevision: RevisionSchema,
    currentState: CommerceCustomerProfileStateSchema,
    outcome: Schema.Literal('REACTIVATION_RECONFIRMATION_REQUIRED'),
  }),
  Schema.Struct({
    currentRevision: RevisionSchema,
    outcome: Schema.Literal('IDEMPOTENT'),
    resultingState: CommerceCustomerProfileStateSchema,
  }),
  Schema.Struct({
    outcome: Schema.Literal('APPLIED'),
    resultingRevision: RevisionSchema,
    resultingState: CommerceCustomerProfileStateSchema,
  }),
]);
export type ProfileLifecycleDecision = typeof ProfileLifecycleDecisionSchema.Type;

export const ProfileCreateTriggerSchema = Schema.Literals([
  'AUTHORIZED_ONBOARDING',
  'ENSURE_BEFORE_ORDER_ACCEPTANCE',
  'GUEST_RETAIL_ATTRIBUTION',
]);

const ProfileCreateObservedStateSchema = Schema.Literals([
  'ABSENT',
  'ACTIVE',
  'SUSPENDED',
  'ARCHIVED',
  'SUBJECT_NOT_RESOLVED_OR_INVALID',
  'COUNTERPARTY_ROLE_NOT_ELIGIBLE',
  'PROFILE_KIND_OR_SUBJECT_CONFLICT',
  'PROFILE_RECONCILIATION_REQUIRED',
  'CURRENT_STATE_CONFLICT',
  'DEPENDENCY_UNAVAILABLE',
  'PERSISTENCE_UNAVAILABLE',
  'COMMIT_INDETERMINATE',
]);
export type ProfileCreateObservedState = typeof ProfileCreateObservedStateSchema.Type;

export const DependencyFreshnessSchema = Schema.Struct({
  observedAt: ProfileInstantSchema,
  revision: Schema.optionalKey(ProfileBoundedKeySchema),
  sourceModuleId: ProfileBoundedKeySchema,
  status: Schema.Literals(['CURRENT', 'STALE', 'UNAVAILABLE', 'INDETERMINATE']),
});

export const ProfileReadProvenanceSchema = Schema.Struct({
  freshness: DependencyFreshnessSchema,
  projection: Schema.Literals([
    'PROFILE',
    'PARTY_REGISTRY',
    'RETAIL_BINDING',
    'COUNTERPARTY_ACCESS',
    'OWNING_CAPABILITY',
  ]),
  sourceResourceRef: Schema.optionalKey(ProfileBoundedKeySchema),
});

const CART_OWNING_CAPABILITY = 'commerce.cart' as const;
const RETAIL_CART_READ = 'retail.cart.read' as const;
const RETAIL_CART_PREPARE = 'retail.cart.prepare' as const;
const RETAIL_PURCHASE_SUBMIT = 'retail.purchase.submit' as const;

export const RETAIL_PORTAL_PERMISSION_CODES = [
  'retail.profile.read',
  'retail.settings.payment_term_preference.manage',
  'retail.address_book.use',
  'retail.address_book.manage',
  'retail.history.read',
  'retail.repeat_order',
  RETAIL_CART_READ,
  RETAIL_CART_PREPARE,
  RETAIL_PURCHASE_SUBMIT,
  'retail.aftercare.read',
  'retail.claim.create',
  'retail.consent.manage',
  'retail.notifications.manage',
] as const;

export const RetailPortalPermissionCodeSchema = Schema.Literals(RETAIL_PORTAL_PERMISSION_CODES);
export type RetailPortalPermissionCode = typeof RetailPortalPermissionCodeSchema.Type;

export const RETAIL_PORTAL_PERMISSION_CATALOG = [
  {
    code: 'retail.profile.read',
    evidenceSensitivity: 'sensitive',
    launchBaseline: true,
    meaning: 'Read the permitted Current Commerce Retail Customer Profile view.',
    optionalCapability: null,
    owningCapability: 'commerce.customer-context.profile',
    protectedEntrypoints: [
      'commerce.customer-context.api.customer-payment-term-entitlement-read',
      'commerce.customer-context.api.customer-price-group-assignment-read',
      'commerce.customer-context.api.customer-price-group-resolution',
      'commerce.customer-context.api.customer-profile-read',
      'commerce.customer-context.api.customer-profile-trading-gate',
      'commerce.customer-context.api.customer-purchasing-context',
      'commerce.customer-context.api.market-subject-restrictions-current',
      'commerce.customer-context.api.payment-terms-resolution',
      'commerce.customer-context.api.portal-access-subjects',
      'commerce.customer-context.api.purchase-currency-resolution',
      'commerce.customer-context.api.retail-portal-profile-binding-read',
      'commerce.customer-context.api.retail-principal-resolution',
    ],
  },
  {
    code: 'retail.settings.payment_term_preference.manage',
    evidenceSensitivity: 'sensitive',
    launchBaseline: false,
    meaning: 'Select or clear a preference among already entitled Payment Terms.',
    optionalCapability: 'PAYMENT_TERM_PREFERENCE',
    owningCapability: 'commerce.customer-context.customer-payment-terms',
    protectedEntrypoints: ['commerce.customer-context.change-retail-payment-term-preference'],
  },
  {
    code: 'retail.address_book.use',
    evidenceSensitivity: 'standard',
    launchBaseline: true,
    meaning: 'Use permitted address candidates for a purchase by the bound profile.',
    optionalCapability: null,
    owningCapability: 'commerce.customer-context.address-book',
    protectedEntrypoints: [
      'commerce.customer-context.api.delivery-destination-resolution',
      'commerce.customer-context.api.invoice-recipient-resolution',
      'commerce.customer-context.api.saved-address-defaults',
      'commerce.customer-context.api.saved-address-detail',
      'commerce.customer-context.api.saved-address-list',
    ],
  },
  {
    code: 'retail.address_book.manage',
    evidenceSensitivity: 'sensitive',
    launchBaseline: true,
    meaning: 'Manage Commerce-owned saved addresses and persistent defaults.',
    optionalCapability: null,
    owningCapability: 'commerce.customer-context.address-book',
    protectedEntrypoints: [
      'commerce.customer-context.add-saved-address',
      'commerce.customer-context.clear-default-billing-address',
      'commerce.customer-context.clear-default-delivery-destination',
      'commerce.customer-context.remove-saved-address',
      'commerce.customer-context.set-default-billing-address',
      'commerce.customer-context.set-default-delivery-destination',
      'commerce.customer-context.update-saved-address',
    ],
  },
  {
    code: 'retail.history.read',
    evidenceSensitivity: 'sensitive',
    launchBaseline: true,
    meaning: 'Read Orders independently made customer-visible to the bound profile.',
    optionalCapability: null,
    owningCapability: 'commerce.customer-context.history',
    protectedEntrypoints: [
      'commerce.customer-context.api.customer-archive',
      'commerce.customer-context.api.customer-record-visibility',
      'commerce.customer-context.api.retail-order-history',
      'commerce.customer-context.api.retail-order-history-detail',
    ],
  },
  {
    code: 'retail.repeat_order',
    evidenceSensitivity: 'standard',
    launchBaseline: true,
    meaning: 'Prepare a new Cart from an eligible visible historical Order.',
    optionalCapability: null,
    owningCapability: CART_OWNING_CAPABILITY,
    protectedEntrypoints: [
      'commerce.customer-context.api.repeat-order-preparation',
      'commerce.customer-context.repeat-retail-order',
    ],
  },
  {
    code: RETAIL_CART_READ,
    evidenceSensitivity: 'sensitive',
    launchBaseline: true,
    meaning: 'Read and restore the bound profile’s own OPEN Cart in the exact Cart Scope.',
    optionalCapability: null,
    owningCapability: CART_OWNING_CAPABILITY,
    protectedEntrypoints: [],
  },
  {
    code: RETAIL_CART_PREPARE,
    evidenceSensitivity: 'standard',
    launchBaseline: true,
    meaning:
      'Create and change the bound profile’s own purchase intent in an OPEN Cart; grants no read of its content.',
    optionalCapability: null,
    owningCapability: CART_OWNING_CAPABILITY,
    protectedEntrypoints: [],
  },
  {
    code: RETAIL_PURCHASE_SUBMIT,
    evidenceSensitivity: 'critical',
    launchBaseline: true,
    meaning:
      'Submit the bound profile’s own current purchase from its OPEN Cart in Checkout; grants no read or preparation of it.',
    optionalCapability: null,
    owningCapability: 'commerce.checkout',
    protectedEntrypoints: [],
  },
  {
    code: 'retail.aftercare.read',
    evidenceSensitivity: 'sensitive',
    launchBaseline: true,
    meaning: 'Read customer-visible Claim and aftercare records.',
    optionalCapability: null,
    owningCapability: 'commerce.claims',
    protectedEntrypoints: [],
  },
  {
    code: 'retail.claim.create',
    evidenceSensitivity: 'sensitive',
    launchBaseline: true,
    meaning: 'Create a Claim for an eligible visible Order line.',
    optionalCapability: null,
    owningCapability: 'commerce.claims',
    protectedEntrypoints: [],
  },
  {
    code: 'retail.consent.manage',
    evidenceSensitivity: 'critical',
    launchBaseline: true,
    meaning: 'Manage consent preferences through their owning capability.',
    optionalCapability: null,
    owningCapability: 'privacy.core',
    protectedEntrypoints: ['commerce.customer-context.api.retail-consent-binding'],
  },
  {
    code: 'retail.notifications.manage',
    evidenceSensitivity: 'standard',
    launchBaseline: false,
    meaning: 'Manage notification preferences when enabled.',
    optionalCapability: 'NOTIFICATIONS',
    owningCapability: 'communications.core',
    protectedEntrypoints: [],
  },
] as const satisfies readonly {
  readonly code: RetailPortalPermissionCode;
  readonly evidenceSensitivity: 'standard' | 'sensitive' | 'critical';
  readonly launchBaseline: boolean;
  readonly meaning: string;
  readonly optionalCapability: null | string;
  readonly owningCapability: string;
  /** The Actions and Reads of this module that require the code; empty while none enforces it. */
  readonly protectedEntrypoints: readonly string[];
}[];

export const RETAIL_PORTAL_SELF_SERVICE_BASELINE = RETAIL_PORTAL_PERMISSION_CATALOG.flatMap(
  ({ code, launchBaseline }) => (launchBaseline ? [code] : []),
);

/**
 * The reviewed catalog revision every grant records. Changing a code, its meaning or the Self-Service membership
 * needs a new revision and a migration: the owner database expands the enrollment bootstrap from the same set, and
 * no catalog edit changes a grant that already exists.
 */
export const RETAIL_PORTAL_PERMISSION_CATALOG_REVISION = 'retail-portal-permission-catalog.v3';

/**
 * The Self-Service set of the previous catalog revision, `retail-portal-permission-catalog.v1`. Bindings activated
 * before `v2` hold exactly this set and nothing more: the two Cart codes of `v2` are held only by a Binding the
 * enrollment bootstrap created after it, or that an administrator granted them (#1932). Never regranted.
 */
export const RETAIL_PORTAL_SELF_SERVICE_BASELINE_V1: readonly RetailPortalPermissionCode[] =
  RETAIL_PORTAL_SELF_SERVICE_BASELINE.filter(
    (code) => code !== RETAIL_CART_READ && code !== RETAIL_CART_PREPARE && code !== RETAIL_PURCHASE_SUBMIT,
  );

/**
 * The Self-Service set of catalog revision `retail-portal-permission-catalog.v2`. `v3` adds the submit permission of
 * Checkout (#2113): a Binding enrolled from `v3` on holds it with its other Self-Service grants, and a Binding enrolled
 * before holds it only when an administrator grants it. Never regranted, and an explicit revocation stays effective.
 */
export const RETAIL_PORTAL_SELF_SERVICE_BASELINE_V2: readonly RetailPortalPermissionCode[] =
  RETAIL_PORTAL_SELF_SERVICE_BASELINE.filter((code) => code !== RETAIL_PURCHASE_SUBMIT);

// oxlint-disable-next-line eslint/no-unused-vars -- Reserved private schema retained as part of the generated profile contract structure.
const RetailPortalAuthorityGroupSchema = Schema.Struct({
  groupKey: Schema.Literal('RETAIL_PORTAL_SELF_SERVICE'),
  permissions: Schema.Array(RetailPortalPermissionCodeSchema).check(
    Schema.isMinLength(RETAIL_PORTAL_SELF_SERVICE_BASELINE.length),
    Schema.makeFilter((permissions) =>
      new Set(permissions).size === permissions.length ? undefined : 'Authority group Permission codes must be unique',
    ),
    Schema.makeFilter((permissions) => {
      const permissionSet = new Set(permissions);
      return RETAIL_PORTAL_SELF_SERVICE_BASELINE.every((permission) => permissionSet.has(permission))
        ? undefined
        : 'Retail Portal Self-Service must retain every reviewed baseline Permission';
    }),
  ),
  version: ProfileBoundedKeySchema,
});

/**
 * The binding lifecycle. Its authorization is written with the same transition, so the durable
 * authorization state names this same vocabulary.
 */
export const RetailPortalBindingStateSchema = Schema.Literals(['ACTIVE', 'REVOKED']);
export type RetailPortalBindingState = typeof RetailPortalBindingStateSchema.Type;
export const RetailPortalBindingAuthorizationOperationSchema = Schema.Literals(['grant', 'revoke']);
export type RetailPortalBindingAuthorizationOperation = typeof RetailPortalBindingAuthorizationOperationSchema.Type;

export const ReconciliationCaseStateSchema = Schema.Literals(['OPEN', 'BLOCKED', 'READY_TO_COMPLETE', 'COMPLETED']);

export const RECONCILIATION_REQUIRED_OWNERS = [
  'PROFILE_LIFECYCLE',
  'CUSTOMER_GROUP_MEMBERSHIP',
  'PRICE_GROUP_ASSIGNMENT',
  'PAYMENT_TERMS',
  'ADDRESS_BOOK',
  'RETAIL_PORTAL_BINDING',
  'COUNTERPARTY_ACCESS',
  'PURCHASE_LIMITS',
  'APPROVAL',
  'CONNECTOR_CORRELATION',
] as const;

export const ReconciliationOwnerSchema = Schema.Literals(RECONCILIATION_REQUIRED_OWNERS);
export type ReconciliationOwner = typeof ReconciliationOwnerSchema.Type;

export const ReconciliationOwnerOutcomeSchema = Schema.Struct({
  evidenceRef: Schema.optionalKey(ProfileBoundedKeySchema),
  owner: ReconciliationOwnerSchema,
  status: Schema.Literals(['PENDING', 'RESOLVED', 'BLOCKED', 'NOT_APPLICABLE']),
}).check(
  Schema.makeFilter(({ evidenceRef, status }) =>
    (status === 'RESOLVED' || status === 'NOT_APPLICABLE') && evidenceRef === undefined
      ? 'Completed owner outcomes require a safe evidence reference'
      : undefined,
  ),
);
export type ReconciliationOwnerOutcome = typeof ReconciliationOwnerOutcomeSchema.Type;

const GuestPartyResolutionOutcomeSchema = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal('EXISTING_PARTY_RESOLVED'), partyRef: PartyRefSchema }),
  Schema.Struct({ outcome: Schema.Literal('UNRESOLVED_PARTY_CREATED'), partyRef: PartyRefSchema }),
  Schema.Struct({ caseRef: ProfileBoundedKeySchema, outcome: Schema.Literal('AMBIGUOUS_MATCH') }),
  Schema.Struct({
    outcome: Schema.Literal('INVALID_OR_INSUFFICIENT_EVIDENCE'),
    reason: BoundedReasonSchema,
  }),
  Schema.Struct({
    outcome: Schema.Literal('PARTY_OWNER_UNAVAILABLE'),
    retryable: Schema.Literal(true),
  }),
  Schema.Struct({
    outcome: Schema.Literal('PARTY_OWNER_INDETERMINATE'),
    retryable: Schema.Literal(true),
  }),
]);
export type GuestPartyResolutionOutcome = typeof GuestPartyResolutionOutcomeSchema.Type;

export const ProfileRevisionSchema = RevisionSchema;
export const ProfileBoundedReasonSchema = BoundedReasonSchema;
