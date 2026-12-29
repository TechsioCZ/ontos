/**
 * The consumer views of the two Commerce Purchasing Context operations a channel consumer calls before a Cart exists:
 * `commerce.customer-context.api.storefront-purchasing-context` (asked as the storefront workload) and
 * `commerce.customer-context.api.customer-purchasing-context` (asked as the signed-in customer). A context is for
 * display only: it carries no Quotation, commitment, Permission or Guest history. The owner uses these schemas.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { ownerReadProblems } from './owner-problems.ts';

const reference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());
/** A sealed reference of this owner, as the display pattern (ADR-0036) states it. */
export const PurchasingContextReferenceSchema = reference;
// Branded identifiers, published as the plain strings the consumer view is read and written with.
const uuidText = Schema.String.check(Schema.isUUID());
const tenantId = Schema.toEncoded(uuidText.pipe(Schema.brand('TenantId')));
const legalEntityId = Schema.toEncoded(uuidText.pipe(Schema.brand('LegalEntityId')));
const marketId = Schema.toEncoded(uuidText.pipe(Schema.brand('MarketId')));
const profileId = Schema.toEncoded(uuidText.pipe(Schema.brand('ProfileId')));
const counterpartyId = Schema.toEncoded(uuidText.pipe(Schema.brand('CounterpartyId')));
const principalId = Schema.toEncoded(reference.pipe(Schema.brand('PrincipalId')));
const profileResourceId = Schema.toEncoded(reference.pipe(Schema.brand('ProfileResourceId')));
const counterpartyResourceId = Schema.toEncoded(reference.pipe(Schema.brand('CounterpartyResourceId')));
const channel = Schema.Literals(['B2C', 'B2B']);
/**
 * Whether the caller will price anything on what it is issued. Absent is `REQUIRED`. `NOT_NEEDED` is stated only for the
 * removal of a Cart line, which prices nothing: the owner then asks Pricing nothing and seals that Pricing's supported
 * currencies were NOT validated, and whoever prices, adds or changes refuses such a reference.
 */
export const PurchasingContextPricingSchema = Schema.Literals(['REQUIRED', 'NOT_NEEDED']);
const currencyCode = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u));
const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);

const profileRef = Schema.Struct({
  moduleId: Schema.Literal('commerce.customer-context'),
  resourceId: profileResourceId,
  resourceType: Schema.Literals([
    'commerce.customer-context.retail-customer-profile',
    'commerce.customer-context.counterparty-purchasing-profile',
  ]),
  tenantId,
});

const counterpartyRef = Schema.Struct({
  moduleId: Schema.Literal('party.registry'),
  resourceId: counterpartyResourceId,
  resourceType: Schema.Literal('party.registry.counterparty'),
  tenantId,
});

const guestSubject = Schema.Struct({
  guestEvidenceRef: reference,
  guestSessionRef: reference,
  kind: Schema.Literal('GUEST'),
});

const profileSubject = Schema.Struct({
  authorizationSubject: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('RETAIL') }),
    Schema.Struct({ counterpartyRef, kind: Schema.Literal('COUNTERPARTY') }),
  ]),
  kind: Schema.Literal('PROFILE'),
  profileRef,
});

const decisionBinding = Schema.Struct({ decisionRef: reference, decisionRevision: reference });

/** The Commerce Purchasing Context Pricing consumes, exactly as issued. A consumer never edits or completes it. */
export const IssuedPurchasingContextViewSchema = Schema.Struct({
  accessDecision: decisionBinding,
  actor: Schema.Union([
    Schema.Struct({ guestEvidenceRef: reference, guestSessionRef: reference, kind: Schema.Literal('GUEST') }),
    Schema.Struct({ kind: Schema.Literal('PRINCIPAL'), principalId }),
  ]),
  commercialSettingsDecision: decisionBinding,
  contextRef: reference,
  contextRevision: reference,
  currencyResolution: Schema.Struct({ currencyCode, resolutionRef: reference, resolutionRevision: reference }),
  subject: Schema.Union([guestSubject, profileSubject]),
});
export type IssuedPurchasingContextView = typeof IssuedPurchasingContextViewSchema.Type;

/** The exact commercial scope the context was issued for, and how long Customer Context verifies it. */
const issuedScope = {
  channelId: channel,
  currencyCode,
  marketId,
  operationTime: instant,
  sellingLegalEntityId: legalEntityId,
  validUntil: instant,
} as const;

export const StorefrontPurchasingContextViewRequestSchema = Schema.Struct({
  channel,
  /** Explicit Purchase Currency Choice. Absent: the one Current policy default. */
  currencyCode: Schema.optionalKey(currencyCode),
  /** The owner's Guest session the visitor holds (`B2C` only). Absent: the display-only anonymous context. */
  guestSessionRef: Schema.optionalKey(reference),
  /** Explicit Market selection. Absent: the sole eligible or the policy default Market. */
  marketId: Schema.optionalKey(marketId),
  /** Absent: `REQUIRED`, Pricing's support is validated. See `PurchasingContextPricingSchema`. */
  pricing: Schema.optionalKey(PurchasingContextPricingSchema),
});
export type StorefrontPurchasingContextViewRequest = typeof StorefrontPurchasingContextViewRequestSchema.Type;

export const StorefrontPurchasingContextViewSchema = Schema.Union([
  Schema.Struct({
    ...issuedScope,
    /** The storefront reference a signed-in customer's context is issued from. */
    marketContextRef: reference,
    outcome: Schema.Literal('ISSUED'),
    /** The Guest context of anonymous B2C display. B2B has no anonymous purchasing context. */
    purchasingContext: Schema.optionalKey(IssuedPurchasingContextViewSchema),
  }),
  Schema.Struct({
    outcome: Schema.Literals([
      'MARKET_SELECTION_REQUIRED',
      'MARKET_UNAVAILABLE_FOR_SELECTION',
      'CURRENCY_UNAVAILABLE',
      /** Pricing could not answer the currency-support read. No display context was issued. */
      'PRICING_CURRENCY_SUPPORT_UNAVAILABLE',
      /** The presented Guest session is unknown, of another Storefront or company, expired or revoked. */
      'GUEST_SESSION_NOT_CURRENT',
    ]),
  }),
]);
export type StorefrontPurchasingContextView = typeof StorefrontPurchasingContextViewSchema.Type;

export const CustomerPurchasingContextViewRequestSchema = Schema.Struct({
  marketContextRef: reference,
  subject: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('RETAIL'), profileId }),
    Schema.Struct({ counterpartyId, kind: Schema.Literal('COUNTERPARTY') }),
  ]),
});
export type CustomerPurchasingContextViewRequest = typeof CustomerPurchasingContextViewRequestSchema.Type;

export const CustomerPurchasingContextViewSchema = Schema.Union([
  Schema.Struct({
    ...issuedScope,
    outcome: Schema.Literal('ISSUED'),
    purchasingContext: IssuedPurchasingContextViewSchema,
  }),
  Schema.Struct({
    outcome: Schema.Literals([
      /** The storefront reference is not one this storefront and company may still use for this profile and Market. */
      'MARKET_CONTEXT_NOT_CURRENT',
      /** The Principal holds no Current right to the selected profile, or the profile does not trade. */
      'PROFILE_NOT_AVAILABLE',
      'PROFILE_RECONCILIATION_REQUIRED',
    ]),
  }),
]);
export type CustomerPurchasingContextView = typeof CustomerPurchasingContextViewSchema.Type;

export const StorefrontPurchasingContextViewApi = HttpApi.make('StorefrontPurchasingContextViewApi').add(
  HttpApiGroup.make('storefrontPurchasingContext').add(
    HttpApiEndpoint.post('execute', '/reads/storefront-purchasing-context', {
      error: ownerReadProblems('StorefrontPurchasingContext'),
      payload: StorefrontPurchasingContextViewRequestSchema,
      success: StorefrontPurchasingContextViewSchema,
    }),
  ),
);

export const CustomerPurchasingContextViewApi = HttpApi.make('CustomerPurchasingContextViewApi').add(
  HttpApiGroup.make('customerPurchasingContext').add(
    HttpApiEndpoint.post('execute', '/reads/customer-purchasing-context', {
      error: ownerReadProblems('CustomerPurchasingContext'),
      payload: CustomerPurchasingContextViewRequestSchema,
      success: CustomerPurchasingContextViewSchema,
    }),
  ),
);

const principalSubjectRef = Schema.Struct({
  actorPrincipalId: principalId,
  kind: Schema.Literal('PROFILE'),
  partyAuthorityRef: reference,
  partyAuthorityRevisionRef: reference,
  subject: profileSubject,
  subjectAuthorityRef: reference,
  subjectAuthorityRevisionRef: reference,
});

const guestSubjectAuthority = Schema.Struct({
  guestEvidenceAuthorityRef: reference,
  guestSessionAuthorityRef: reference,
  kind: Schema.Literal('GUEST'),
  subject: guestSubject,
  subjectAuthorityRevisionRef: reference,
});

/**
 * `commerce.customer-context.api.purchasing-context-resolution`: asks the owner about one context it issued, by
 * reference alone. `operationTime` is the instant the caller evaluates for; absent, the owner's own now.
 */
export const PurchasingContextResolutionViewRequestSchema = Schema.Struct({
  contextRef: reference,
  operationTime: Schema.optionalKey(instant),
});

/**
 * The verified answer states the Purchase Context verification the owner would give for that context: the request it
 * holds for and the owner's evidence. Anything else, expired or revoked included, is one answer without a reason.
 */
export const PurchasingContextResolutionViewSchema = Schema.Union([
  Schema.Struct({
    evidence: Schema.Struct({
      currentness: Schema.Struct({
        evaluatedAt: instant,
        observedAt: instant,
        validFrom: instant,
        validTo: Schema.Union([instant, Schema.Null]),
      }),
      ownerRef: reference,
      ownerRevisionRef: reference,
      subjectAuthority: Schema.Union([principalSubjectRef, guestSubjectAuthority]),
      verificationRef: reference,
      verifiedScope: Schema.Struct({
        channelId: channel,
        legalEntityId,
        marketId,
        tenantId,
      }),
    }),
    outcome: Schema.Literal('PURCHASE_CONTEXT_VERIFIED'),
    request: Schema.Struct({
      actor: Schema.Union([
        Schema.Struct({ kind: Schema.Literal('AUTHENTICATED_CUSTOMER'), principalId }),
        Schema.Struct({ kind: Schema.Literal('GUEST') }),
      ]),
      operationTime: instant,
      purchasingContext: Schema.Struct({
        channelId: channel,
        contextRef: reference,
        contextRevision: reference,
        marketId,
        sellingLegalEntityId: legalEntityId,
      }),
      subject: Schema.Union([guestSubject, profileSubject]),
      tenantId,
    }),
  }),
  Schema.Struct({ outcome: Schema.Literal('PURCHASE_CONTEXT_NOT_CURRENT') }),
]);
export type PurchasingContextResolutionView = typeof PurchasingContextResolutionViewSchema.Type;
